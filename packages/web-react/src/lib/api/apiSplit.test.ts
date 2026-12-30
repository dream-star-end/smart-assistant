import { expect, test } from 'vitest'
import { api } from '../api'
import { integrationsApi } from './integrationsApi'
import { memorySkillsApi } from './memorySkillsApi'
import { projectsApi } from './projectsApi'
import { desktopApi } from './desktopApi'

// FINDINGS §8 C2 (OCV5-475): `api` spreads per-domain objects at their original positions. A key
// present in two parts would be silently overridden by the later one (spread does not error), so
// pin that the parts are disjoint and that every domain entry is exposed on `api` unchanged.
const parts = { projectsApi, memorySkillsApi, integrationsApi }

test('api domain parts are disjoint and exposed on api by reference', () => {
  const seen = new Map<string, string>()
  for (const [part, obj] of Object.entries(parts)) {
    for (const key of Object.keys(obj)) {
      expect(seen.get(key), `${key} in both ${seen.get(key)} and ${part}`).toBeUndefined()
      seen.set(key, part)
      expect(api[key as keyof typeof api], `api.${key}`).toBe(obj[key as keyof typeof obj])
    }
  }
  expect(seen.size).toBe(187)
  expect(api.modelSwitchCost).toBeTypeOf("function")
  expect(api.getMemoryContext).toBeTypeOf("function")
  expect(api.setPersonalMemoryRecall).toBeTypeOf("function")
  expect(api.getPausedMemories).toBeTypeOf("function")
  expect(api.changeMemoryPause).toBeTypeOf("function")
  expect(api.batchDeleteMemoryFiles).toBeTypeOf("function")
  expect(api.getChangelog).toBeTypeOf("function")
  expect(api.preheatSession).toBeTypeOf("function")
  expect(api.listDeveloperApiModels).toBeTypeOf("function")
  expect(api.getDesktopDevices).toBe(desktopApi.getDesktopDevices)
  expect(api.getDesktopDevices).toBeTypeOf("function")
  expect(api.renameDesktopDevice).toBe(desktopApi.renameDesktopDevice)
  expect(api.renameDesktopDevice).toBeTypeOf("function")
  expect(api.revokeDesktopDevice).toBe(desktopApi.revokeDesktopDevice)
  expect(api.revokeDesktopDevice).toBeTypeOf("function")
  expect(api.setDesktopRoutingMode).toBe(desktopApi.setDesktopRoutingMode)
  expect(api.setDesktopRoutingMode).toBeTypeOf("function")
  expect(api.getDesktopReleaseLatest).toBe(desktopApi.getDesktopReleaseLatest)
  expect(api.getDesktopReleaseLatest).toBeTypeOf("function")
  expect(api.getClientBootstrap).toBe(desktopApi.getClientBootstrap)
  expect(api.getClientBootstrap).toBeTypeOf("function")
  expect(api.authorizeNative).toBe(desktopApi.authorizeNative)
  expect(api.authorizeNative).toBeTypeOf("function")
  // OCV5-1176: standalone /org workspace adds 15 org governance API entries (279 → 294).
  // OCV5-1274: Windows desktop E2E adds 5 desktop/bootstrap API entries (294 → 299).
  // Desktop multi-client browser PKCE authorize adds authorizeNative (299 → 300).
  // OCV5-1346: rename one owned desktop device by UUID (300 → 301).
  // OCV5-1377: remove retired frontend research library API proxies (301 → 298).
  // OCV5-1478: persist per-session engine options across devices (+1 top-level API).
  // OCV5-1641: personal recall control, paused list and version-checked state changes (+3).
  expect(Object.keys(api)).toHaveLength(302)
})
