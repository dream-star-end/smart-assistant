/** Advisor settings shared by the read, validate and save paths. Never retain
 * a proven-model list across requests or across a write to the config store. */
import {
  type AdvisorConfigStore,
  type CollaborationConfigDoc,
  CollaborationConfigError,
  resolveSessionCollab,
  resolveSessionEngineOptions,
} from './advisorConfigStore.js'
import {
  ADVISOR_CONSULT_PARENT_REASON,
  advisorConsultParentGate,
  advisorCanonicalModelId,
  assertAdvisorModelAllowed,
  listProvenAdvisorModels,
  openAdvisorEngines,
} from './advisorMode.js'
import { getLocalCatalogView } from './modelCatalogClient.js'

export function isAdvisorConfigError(err: unknown): err is CollaborationConfigError {
  return err instanceof CollaborationConfigError
}

export function advisorSettings(
  doc: CollaborationConfigDoc,
  sessionId: string | undefined,
  includeEngineOptions: boolean,
) {
  const resolved = resolveSessionCollab(doc, sessionId)
  return {
    rev: doc.rev,
    ...(includeEngineOptions && sessionId ? { engineOptions: resolveSessionEngineOptions(doc, sessionId) } : {}),
    defaultMode: doc.defaultMode,
    defaultAdvisorModel: doc.defaultAdvisorModel
      ? advisorCanonicalModelId(doc.defaultAdvisorModel)
      : doc.defaultAdvisorModel,
    session: {
      ...resolved,
      advisorModel: resolved.advisorModel
        ? advisorCanonicalModelId(resolved.advisorModel)
        : resolved.advisorModel,
    },
  }
}

export function advisorParentConflict(engine: string | undefined): string | undefined {
  const gate = advisorConsultParentGate(engine)
  return gate.allowed ? undefined : gate.reason || ADVISOR_CONSULT_PARENT_REASON
}

export async function listAdvisorChoices(store: Pick<AdvisorConfigStore, 'read'>) {
  try {
    const view = await getLocalCatalogView()
    const doc = store.read()
    return listProvenAdvisorModels({
      catalog: view.models,
      provenEngines: [...openAdvisorEngines(), ...doc.provenEngines],
      provenCcbModels: doc.provenCcbModels,
    })
  } catch (err) {
    return {
      advisorModels: [] as Array<{ id: string; label: string; engine: string }>,
      advisorUnavailableReason: `catalog unavailable: ${String((err as Error)?.message ?? err)}`,
    }
  }
}

export function resolveAdvisorChoice(
  requested: string,
  listed: Awaited<ReturnType<typeof listAdvisorChoices>>,
) {
  const allowed = assertAdvisorModelAllowed({
    requested,
    advisorModels: listed.advisorModels,
    unavailableReason: listed.advisorUnavailableReason,
  })
  if (allowed.ok) return allowed
  return {
    ...allowed,
    catalogUnavailable: listed.advisorUnavailableReason?.startsWith('catalog unavailable') === true,
  }
}
