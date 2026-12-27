import { cursorModelById, type CursorEngineModel } from '@openclaude/protocol/engineModels'

export function cursorDefFor(modelId: string | null | undefined): CursorEngineModel | undefined {
  return cursorModelById(modelId)
}

/** The Cursor picker entry for a catalog row: only a row the catalog routes to the Cursor engine is a
 * Cursor family (its levels are separate ids). OCV5-378: box-claude-* run on the Box model route
 * (engine ccb) and take the platform effort picker. A row without an engine (legacy projection)
 * keeps the static list. */
export function cursorPickerDef(
  model: { id: string; engine?: string } | null | undefined,
): CursorEngineModel | undefined {
  if (!model || (model.engine !== undefined && model.engine !== 'cursor')) return undefined
  return cursorModelById(model.id)
}
