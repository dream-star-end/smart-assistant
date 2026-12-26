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
  previewProjectContext: typeof import('../projectContextPreview.js').previewProjectContext
  summarizeProjectContext: typeof import('../projectContextPreview.js').summarizeProjectContext
  runtime(): Promise<Pick<typeof import('../projectContextRuntime.js'), 'resolveTurnProjectContext'>>
}>

export const projectInspection = () => resolveGatewayPort<ProjectInspectionPort>('projectInspection')
