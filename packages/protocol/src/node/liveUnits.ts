/** Node's sole live-unit input. Resolve just this flag per call, not at module load. */
import process from 'node:process'
import { isLiveUnitsEnabled as readPolicy } from '../liveUnits.js'

export function isLiveUnitsEnabled(
  env: NodeJS.ProcessEnv = { OC_LIVE_FRAMES_UNITS: process.env.OC_LIVE_FRAMES_UNITS },
): boolean {
  return readPolicy(env)
}

export {
  reduceLiveFrames, serveLiveUnits, fallbackLiveUnitsPage, continueReduceLiveFrames,
  assembleLiveUnitsPage, assembleLiveUnitsFromState, foldLiveUnitStateForCheckpoint, parseLiveUnitCheckpoint,
  choosePayloadRefSource, LIVE_UNITS_REDUCER_EPOCH, LIVE_UNITS_DEFAULT_N, LIVE_UNITS_MAX_N,
  LIVE_UNITS_DEFAULT_K, LIVE_UNITS_BLOCK_PREVIEW_MAX, LIVE_UNITS_FIRST_PACK_MAX_BYTES,
  LIVE_UNITS_REDUCE_DEADLINE_MS, LIVE_UNITS_CHECKPOINT_PREVIEW_MAX, LIVE_UNITS_CHECKPOINT_MAX_BYTES,
  type LiveUnitsDegraded, type LivePayloadRef, type LiveChildBlock, type LiveUnitKind, type LiveUnit,
  type LiveFrameInput, type LiveUnitState, type LiveUnitsResume, type LiveUnitsPage,
  type ReduceLiveFramesOptions, type ServeLiveUnitsOptions, type LiveOrTapePayloadSource,
} from '../liveUnits.js'
