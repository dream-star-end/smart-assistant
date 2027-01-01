import { resolveGatewayPort } from '../gatewayTypes.js'

export type AssistantBoardPort = Readonly<{
  open(): import('../taskboard/db/schema.js').TaskboardDb | null
  getSettings: typeof import('../taskboard/db/settings.js').getSettings
  getTicket: typeof import('../taskboard/db/tickets.js').getTicket
  updateTicket: typeof import('../taskboard/db/tickets.js').updateTicket
  assertTransition: typeof import('../taskboard/stateMachine.js').assertTransition
  recordActivity: typeof import('../taskboard/httpValidators.js').recordActivity
  recordAudit: typeof import('../taskboard/httpValidators.js').recordAudit
}>

export type ProjectAssetIo = Readonly<{
  parseDocument: typeof import('../documentParser.js').parseDocument
  deduplicateColdGeneratedCasFiles: typeof import('../generatedCasDedup.js').deduplicateColdGeneratedCasFiles
}>

export type ConsolidationPort = Readonly<{
  observeMemoryTurnForConsolidation: typeof import('../ocp07MemoryBridge.js').observeMemoryTurnForConsolidation
  runOcp07IdleConsolidationCycle: typeof import('../ocp07MemoryBridge.js').runOcp07IdleConsolidationCycle
}>

export const assistantBoard = () => resolveGatewayPort<AssistantBoardPort>('assistantBoard')
export const projectAssetIo = () => resolveGatewayPort<ProjectAssetIo>('projectAssetIo')
export const consolidation = () => resolveGatewayPort<ConsolidationPort>('memoryConsolidation')

export type ProjectInspectionPort = Readonly<{
  previewProjectContext: ReturnType<typeof import('../projectContextPreview.js').createProjectPreview>
  summarizeProjectContext: typeof import('../projectContextPreview.js').summarizeProjectContext
  runtime(): Promise<Pick<typeof import('../projectContextRuntime.js'), 'resolveTurnProjectContext'>>
}>

export const projectInspection = () => resolveGatewayPort<ProjectInspectionPort>('projectInspection')

export type MediaAlbum = Pick<
  typeof import('../mediaGarden.js'),
  'readMediaGarden' | 'updateMediaGarden' | 'albumThumb'
>
export type LoadMediaAlbum = () => Promise<MediaAlbum>
export const loadMediaAlbum = () => resolveGatewayPort<LoadMediaAlbum>('mediaAlbum')()

export type MemoryControlsPort = Readonly<{
  locateEvidenceSpan: typeof import('../memoryProvenance.js').locateEvidenceSpan
  matchMemorySource: typeof import('../memoryProvenance.js').matchMemorySource
  rememberMemoryOrigin: typeof import('../memoryProvenance.js').rememberMemoryOrigin
  reconcileMemoryRetirements: typeof import('../memoryProvenance.js').reconcileMemoryRetirements
  verifiedMemoryOrigin: typeof import('../memoryProvenance.js').verifiedMemoryOrigin
  forgetMemoryOrigin: typeof import('../memoryProvenance.js').forgetMemoryOrigin
  retireMemorySource: typeof import('../memoryProvenance.js').retireMemorySource
  invalidateMemoryHints: typeof import('../engine/memoryPromptPolicy.js').invalidateMemoryHints
  recordProvidedMemoryHints: typeof import('../memoryTurnObserver.js').recordProvidedMemoryHints
}>

export const memoryControls = () => resolveGatewayPort<MemoryControlsPort>('memoryControls')
