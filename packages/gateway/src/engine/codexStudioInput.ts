import { join } from 'node:path'
import { getCodexNativeGeneration } from './codexNativeGeneration.js'
import { NATIVE_HOME } from './codexNativeCatalog.js'
import { STUDIO, STUDIO_VERSION, studioName } from './codexNativeStudio.js'

// A fresh text block is the capability, not a user-provided name/path, wire
// field, session property or prompt marker. JSON replay cannot copy the pin.
export type StudioPin = { generation: number; sessionKey: string; names: readonly string[] }
const pins = new WeakMap<object, StudioPin>()

export function pinStudioTurn(textBlock: object, pin: StudioPin) {
  pins.set(textBlock, { ...pin, names: [...new Set(pin.names.filter(studioName))] })
}

export function studioTurnPin(input: string | readonly object[]): StudioPin | undefined {
  if (typeof input !== 'string' && input.length) {
    for (const block of input) {
      const pin = pins.get(block)
      if (pin) return pin
    }
  }
}

export function studioSkillInputs(pin: StudioPin, sessionKey: string) {
  if (pin.generation !== getCodexNativeGeneration() || pin.sessionKey !== sessionKey) return []
  return pin.names.filter(studioName).map(name => ({
    type: 'skill', name: name + ':index',
    path: join(NATIVE_HOME, 'plugins/cache', STUDIO, name, STUDIO_VERSION, 'skills/index/SKILL.md'),
  }))
}
