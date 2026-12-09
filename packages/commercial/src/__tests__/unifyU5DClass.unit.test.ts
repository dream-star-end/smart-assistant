/** OCV5-1166 U5 D-class: config-first reads with legacy flavor fallback. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  configureModelAvailability, isGrokEnabled, isLocalCcDisabled, isModelAvailable,
  modelAvailableByPolicy,
} from '../billing/modelAvailability.js'
import type { FlavorIdentity } from '../flavor/assertFlavor.js'
import { projectIdentityCompat, registeredIdentityCompatProfiles } from '../identity/identityCompat.js'
import { SELFHOST_PLUGIN_SLUGS, availablePluginSlugs, configurePluginCatalog, isPluginAvailable } from '../plugins/catalogPolicy.js'

const root = mkdtempSync(join(tmpdir(), 'ocv5-1166-d-'))
mkdirSync(join(root, 'deploy/v5-selfhost'), { recursive: true })
function selfhostIdentity(): Extract<FlavorIdentity, { status: 'ok' }> {
  return { status: 'ok', flavor: 'selfhost', manifestPath: join(root, 'release-flavor.json'), manifest: {
    schema: 1, flavor: 'selfhost', builder: 'deploy-v5-selfhost.sh', sourceCommit: 'a'.repeat(40),
    expectedHosts: [], expectedRoots: [], expectedDbNames: [], guardGeneration: 1,
  } }
}
const none: NodeJS.ProcessEnv = {}

test('pure policy: local CC and Grok switches are independent', () => {
  assert.equal(modelAvailableByPolicy(true, true, 'claude-opus-4-7'), false)
  assert.equal(modelAvailableByPolicy(true, true, 'claude-opus-4-7-remote'), true)
  assert.equal(modelAvailableByPolicy(false, true, 'claude-opus-4-7'), true)
  assert.equal(modelAvailableByPolicy(false, false, 'grok-build-fast'), false)
  assert.equal(modelAvailableByPolicy(false, false, 'gpt-6-luna'), true)
})

test('model availability: no identity → defaults; explicit env on/off wins', () => {
  assert.equal(isLocalCcDisabled(none), false)
  assert.equal(isGrokEnabled(none), true)
  assert.equal(isLocalCcDisabled({ OC_LOCAL_CC_DISABLED: '1' }), true)
  assert.equal(isGrokEnabled({ OC_GROK_ENABLED: 'false' }), false)
  assert.equal(isModelAvailable('claude-sonnet-4-6'), true)
})

test('model availability: selfhost legacy fallback, explicit config overrides it', () => {
  writeFileSync(join(root, 'deploy/v5-selfhost/model-availability.json'), JSON.stringify({ grokEnabled: false }))
  configureModelAvailability(selfhostIdentity())
  // legacy: selfhost ⇒ local CC disabled, grok from deploy policy file
  assert.equal(isLocalCcDisabled(none), true)
  assert.equal(isGrokEnabled(none), false)
  assert.equal(isModelAvailable('claude-sonnet-4-6'), false)
  assert.equal(isModelAvailable('claude-sonnet-4-6-go'), true)
  assert.equal(isModelAvailable('grok-build'), false)
  // explicit config beats legacy in both directions
  assert.equal(isLocalCcDisabled({ OC_LOCAL_CC_DISABLED: 'false' }), false)
  assert.equal(isGrokEnabled({ OC_GROK_ENABLED: 'true' }), true)
})

test('plugin allowlist: empty = full catalog, explicit list restricts, legacy selfhost fallback', () => {
  assert.equal(availablePluginSlugs(none), null)
  assert.equal(availablePluginSlugs({ OC_PLUGIN_CATALOG_ALLOWLIST: '' }), null)
  assert.deepEqual(availablePluginSlugs({ OC_PLUGIN_CATALOG_ALLOWLIST: 'github, notion' }), ['github', 'notion'])
  assert.equal(isPluginAvailable('notion'), true, 'no identity, no config → unrestricted')
  configurePluginCatalog(selfhostIdentity())
  assert.deepEqual(availablePluginSlugs(none), [...SELFHOST_PLUGIN_SLUGS])
  assert.equal(isPluginAvailable('notion'), false)
  assert.equal(isPluginAvailable('github'), true)
  assert.deepEqual(availablePluginSlugs({ OC_PLUGIN_CATALOG_ALLOWLIST: 'notion' }), ['notion'])
})

test('identity aliases: data-driven per uid; legacy selfhost uid3 fallback', () => {
  const alias = { uid: '7', profileId: 'p7', legacyAgentId: 'butler', canonicalAgentId: 'personal-butler',
    localPersonaPath: 'agents/butler/CLAUDE.md', localSkillStorageId: 'butler' }
  const env = { OC_IDENTITY_AGENT_ALIASES_JSON: JSON.stringify([alias]) }
  // explicit config: no flavor identity required, only the matching uid
  assert.deepEqual(registeredIdentityCompatProfiles(undefined, 7, env), [{
    profileId: 'p7', legacyAgentId: 'butler', canonicalAgentId: 'personal-butler',
    localPersonaPath: 'agents/butler/CLAUDE.md', localSkillStorageId: 'butler',
  }])
  assert.equal(registeredIdentityCompatProfiles(undefined, 8, env).length, 0)
  // explicit config replaces the legacy default for uid3
  assert.equal(registeredIdentityCompatProfiles(selfhostIdentity(), 3, env).length, 0)
  // legacy fallback
  const legacy = registeredIdentityCompatProfiles(selfhostIdentity(), 3n, none)
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0]!.profileId, 'selfhost-u3-butler-v1')
  assert.equal(registeredIdentityCompatProfiles(selfhostIdentity(), 4, none).length, 0)
  assert.equal(registeredIdentityCompatProfiles(undefined, 3, none).length, 0)
  // invalid JSON ignored → falls back to legacy
  assert.equal(registeredIdentityCompatProfiles(selfhostIdentity(), 3, { OC_IDENTITY_AGENT_ALIASES_JSON: '{bad' }).length, 1)
  const projection = projectIdentityCompat(7, registeredIdentityCompatProfiles(undefined, 7, env),
    { skills: [], agentSets: { installed: [], presets: [], denied: new Set() } })
  assert.equal(projection.profiles[0]!.readiness, 'unavailable')
})
