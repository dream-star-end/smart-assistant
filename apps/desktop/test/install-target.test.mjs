import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { personalReleaseTag, targetForTag } from '../scripts/prepare-release.mjs'
import { DesktopSettingsStore } from '../src/desktop-settings.mjs'
import { ProfileOriginRegistry, PINNED_APP_ORIGIN, resolveStartUrl } from '../src/security-policy.mjs'
import { resolveProductPartition } from '../src/profileRegistry.mjs'

const origin = 'https://personal.example.org'
const tag = 'desktop-v0.5.4-personal-3b4c25c3b559a494'
const personal = targetForTag(tag, '0.5.4', origin)
const commercial = targetForTag('desktop-v0.5.4', '0.5.4', origin)

test('release tag selects one exact origin; no redirects, environment override or wrong version', () => {
  assert.equal(personalReleaseTag('0.5.4', origin), tag)
  assert.equal(commercial.origin, PINNED_APP_ORIGIN)
  for (const bad of [undefined, PINNED_APP_ORIGIN, 'http://example.org', 'https://a:b@host.test',
    `${origin}/login`, `${origin}?redirect=other`, `${origin}#x`, 'https://other.example.org']) {
    assert.throws(() => targetForTag(tag, '0.5.4', bad))
  }
  assert.throws(() => targetForTag(tag, '0.5.5', origin))
})

test('fresh install, cross-edition install and same-site re-launch preserve profile isolation', async t => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'clarvy-site-'))
  t.after(() => rm(userDataPath, { recursive: true, force: true }))
  async function launch(target) {
    const store = new DesktopSettingsStore({ userDataPath })
    await store.load()
    await store.applyInstallTarget(target)
    const registry = new ProfileOriginRegistry()
    for (const profile of store.customProfiles) registry.register(profile.id, profile.origin)
    registry.setActive(store.activeProfileId)
    const url = resolveStartUrl({ registry, isPackaged: true, devUrl: 'https://other.example.org' })
    return { store, url, partition: resolveProductPartition(registry) }
  }
  const first = await launch(personal)
  assert.equal(first.url, `${origin}/`)
  assert.equal(first.store.customProfiles[0].deployEnv, 'dogfood')
  await first.store.setActiveProfileId('prod')
  assert.equal((await launch(personal)).url, `${PINNED_APP_ORIGIN}/`)
  await first.store.setActiveProfileId('personal')
  const prod = await launch(commercial)
  assert.equal(prod.url, `${PINNED_APP_ORIGIN}/`)
  assert.notEqual(first.partition, prod.partition)
  const back = await launch(personal)
  assert.equal(back.url, `${origin}/`)
  assert.equal(back.store.customProfiles.length, 1)
  const changed = await launch({ edition: 'personal', origin: 'https://new.example.org' })
  assert.equal(changed.url, 'https://new.example.org/')
  assert.notEqual(changed.store.activeProfileId, first.store.activeProfileId)
  assert.equal(changed.store.customProfiles[0].origin, origin)
  await assert.rejects(changed.store.applyInstallTarget({ edition: 'personal', origin: PINNED_APP_ORIGIN }))
})
