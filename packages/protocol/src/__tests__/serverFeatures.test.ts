import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SERVER_FEATURES_OFF,
  isEnvFlagOn,
  parseServerFeatures,
  readServerFeatures,
  serverFeatureContainerEnv,
} from '../serverFeatures.js'

test('isEnvFlagOn accepts 1/true/yes/on only', () => {
  for (const v of ['1', 'true', 'TRUE', ' yes ', 'On']) assert.equal(isEnvFlagOn(v), true, v)
  for (const v of [undefined, null, '', '0', 'false', 'off', 'no', 'enabled', '2']) {
    assert.equal(isEnvFlagOn(v), false, String(v))
  }
})

test('readServerFeatures returns graduated/retired defaults after OCV5-630 flag retirement', () => {
  assert.deepEqual(readServerFeatures({}), {
    chips: true,
    recipeSchedule: true,
    unfiledSuggest: false,
    timelineShadow: false,
  })
  // Retired OCV5-630 env vars no longer flip the feature flags.
  assert.deepEqual(
    readServerFeatures({
      OC_P5_CHIPS: '0',
      OC_P5_RECIPE_SCHEDULE: '0',
      OC_P5_UNFILED_SUGGEST: 'on',
      OC_TIMELINE_LIFECYCLE_SHADOW: '1',
    }),
    { chips: true, recipeSchedule: true, unfiledSuggest: false, timelineShadow: false },
  )
})

test('serverFeatureContainerEnv does not forward retired OCV5-630 env flags', () => {
  assert.deepEqual(serverFeatureContainerEnv({}), [])
  assert.deepEqual(
    serverFeatureContainerEnv({
      OC_P5_CHIPS: 'true',
      OC_P5_RECIPE_SCHEDULE: '1',
      OC_P5_UNFILED_SUGGEST: '1',
      OC_TIMELINE_LIFECYCLE_SHADOW: 'on',
    }),
    [],
  )
})

test('parseServerFeatures fails closed', () => {
  assert.deepEqual(parseServerFeatures(null), SERVER_FEATURES_OFF)
  assert.deepEqual(parseServerFeatures('x'), SERVER_FEATURES_OFF)
  assert.deepEqual(parseServerFeatures({}), SERVER_FEATURES_OFF)
  assert.deepEqual(parseServerFeatures({ features: 'on' }), SERVER_FEATURES_OFF)
  assert.deepEqual(
    parseServerFeatures({
      features: { chips: true, recipeSchedule: 'true', unfiledSuggest: 1, timelineShadow: 'on', other: true },
    }),
    { chips: true, recipeSchedule: false, unfiledSuggest: false, timelineShadow: false },
  )
  assert.ok(Object.isFrozen(SERVER_FEATURES_OFF))
})
