/**
 * Read-only v1 wire identities. Keep each discriminator, engine and model
 * grammar paired for historical rows; this is not a new-execution catalog.
 * Scope validation and envelope verification remain separate.
 */
type LegacyModelFields = { engine?: unknown; canonicalModel?: unknown }

const CC5_MODEL = /^[a-z0-9][a-z0-9._-]{0,63}(?![\s\S])/
const CODEX_MODEL = /^[a-z0-9][a-z0-9._-]{0,56}-remote$/

/** A catalog model slug that a remote target or offer binds to. */
export type Cc5CanonicalModel = string

export function isCc5CanonicalModel(value: unknown): value is Cc5CanonicalModel {
  return typeof value === 'string' && CC5_MODEL.test(value)
}

export const LEGACY_REMOTE_TRACKS = Object.freeze({
  cc5: Object.freeze({
    kind: 'cc5-interactive-v1',
    engine: 'ccb',
    acceptsModel: (fields: LegacyModelFields) => isCc5CanonicalModel(fields.canonicalModel),
  } as const),
  codex: Object.freeze({
    kind: 'codex-app-server-v1',
    engine: 'codex',
    acceptsModel: (fields: LegacyModelFields) =>
      typeof fields.canonicalModel === 'string' && CODEX_MODEL.test(fields.canonicalModel),
  } as const),
})

export function matchesLegacyRemoteModel(
  track: keyof typeof LEGACY_REMOTE_TRACKS,
  fields: LegacyModelFields | null | undefined,
): boolean {
  const identity = LEGACY_REMOTE_TRACKS[track]
  return fields?.engine === identity.engine && identity.acceptsModel(fields)
}
