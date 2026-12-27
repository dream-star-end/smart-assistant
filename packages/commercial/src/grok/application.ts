/** Master-only composition. Pure request/response consumers never load an
 * account pool, billing journal or reservation store via the wire adapter. */
import { getFreshGrokAccessToken } from "../account-pool/grokOAuth.js";
import { deriveEngineSessionId } from "../billing/codexFinalizer.js";
import { settleDurableCodexBilling } from "../billing/durableCodexBilling.js";
import {
  attributeOpenTurn,
  openTurnDispatchColumns,
  visionOpenTurnCtx,
} from "../billing/openTurnAttribution.js";
import { serializeBillingPricing } from "../billing/persistedBillingPricing.js";
import {
  InsufficientCreditsError,
  estimateMaxCost,
  preCheckWithCost,
  releasePreCheck,
} from "../billing/preCheck.js";
import { abortInflightJournal, readJournalForTakeover, startInflightJournal } from "../billing/proxyBilling.js";
import {
  type GrokVisionHandlerDeps,
  type GrokVisionCatalog,
  GROK_VISION_MODEL,
  type VisionRunServices,
  grokRunMaxCost as estimate,
  makeGrokRunner as runner,
  makeGrokVisionHandler as vision,
  resettleGrokRun as resettle,
} from "./visionProxy.js";
import { type GrokWebSearchHandlerDeps, makeGrokWebSearchHandler as search } from "./webSearchProxy.js";

const services: VisionRunServices = Object.freeze({
  getFreshGrokAccessToken, deriveEngineSessionId, settleDurableCodexBilling,
  attributeOpenTurn, openTurnDispatchColumns, visionOpenTurnCtx, serializeBillingPricing,
  InsufficientCreditsError, estimateMaxCost, preCheckWithCost, releasePreCheck,
  abortInflightJournal, readJournalForTakeover, startInflightJournal,
});

export function makeGrokRunner(deps: Parameters<typeof runner>[1]) {
  return runner(services, deps);
}

export function makeGrokVisionHandler(deps: GrokVisionHandlerDeps) {
  return vision(services, deps);
}

export function grokRunMaxCost(catalog: GrokVisionCatalog, model: string = GROK_VISION_MODEL) {
  return estimate(estimateMaxCost, catalog, model);
}

export function resettleGrokRun(deps: Parameters<typeof resettle>[1], input: Parameters<typeof resettle>[2]) {
  return resettle(services, deps, input);
}

export function makeGrokWebSearchHandler(deps: GrokWebSearchHandlerDeps) {
  const freshToken = deps.freshToken ?? ((id: bigint) => getFreshGrokAccessToken(id));
  return search({ ...deps, freshToken });
}
