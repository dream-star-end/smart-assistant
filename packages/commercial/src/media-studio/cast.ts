import type { PoolClient } from 'pg'
import { z } from 'zod'
import { HttpError } from '../http/util.js'
import { EDGE_TTS_VOICES, GEMINI_TTS_VOICES, OPENAI_TTS_VOICES } from './voices/catalog.js'

// Stage choices are explicit; a new profile must not rewrite a shot or change an old take.
const id = z.string().regex(/^[\p{L}\p{N}_-]{1,40}$/u)
const text = (n: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(n)
    .refine((v) => !v.includes('\0'))
const style = text(120).optional()
const voice = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('gemini'), id: z.enum(GEMINI_TTS_VOICES), style }).strict(),
  z.object({ channel: z.literal('openai'), id: z.enum(OPENAI_TTS_VOICES), style }).strict(),
  z.object({ channel: z.literal('edge'), id: z.enum(EDGE_TTS_VOICES) }).strict(),
  z
    .object({
      channel: z.literal('minimax'),
      id: text(128),
      style,
      speed: z.number().min(0.5).max(2).optional(),
    })
    .strict(),
])
const appearance = {
  id,
  age: z.number().int().min(0).max(150).optional(),
  costume: text(200).optional(),
  hair: text(160).optional(),
  assetId: z
    .string()
    .uuid()
    .transform((value) => value.toLowerCase())
    .optional(),
  voice: voice.optional(),
}
const unique = (rows: { id: string }[]) => new Set(rows.map((r) => r.id)).size === rows.length
const profile = z
  .object({
    ...appearance,
    name: text(60),
    identity: text(320).optional(),
    stages: z
      .array(z.object(appearance).strict())
      .max(12)
      .refine(unique, '阶段 id 不能重复')
      .optional(),
  })
  .strict()
const schema = z.array(profile).max(40).refine(unique, '角色 id 不能重复')
export type StudioCast = z.infer<typeof schema>

export function parseCast(value: unknown): StudioCast {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues[0]
  throw new HttpError(
    400,
    'BAD_REQUEST',
    `${['cast', ...(issue?.path ?? [])].join('.')}: ${issue?.message}`,
  )
}

// Only stable uploads from this project. A generated frame can be uploaded once and reused.
export async function checkCastAssets(
  db: PoolClient,
  projectId: string,
  userId: string,
  cast: StudioCast,
) {
  const ids = new Set<string>()
  for (const role of cast) {
    for (const row of [role, ...(role.stages ?? [])])
      if (row.assetId) ids.add(row.assetId.toLowerCase())
  }
  if (!ids.size) return
  const { rows } = await db.query(
    `SELECT id FROM studio_assets WHERE project_id=$1 AND user_id=$2 AND id=ANY($3::uuid[])
       AND kind='upload' AND blob_sha IS NOT NULL AND meta->>'mime' IN ('image/png','image/jpeg','image/webp')`,
    [projectId, userId, [...ids]],
  )
  if (rows.length !== ids.size)
    throw new HttpError(400, 'BAD_REQUEST', 'cast.assetId 必须使用当前项目已上传的图片')
}

/** Human-readable continuity notes only. No asset references or TTS identifiers. */
export function castSummary(cast: unknown, refs: unknown): string {
  if (!Array.isArray(refs) || !refs.length) return ''
  const parsed = schema.safeParse(cast)
  if (!parsed.success) return ''
  const notes = []
  for (const ref of refs.slice(0, 40)) {
    if (typeof ref !== 'string') continue
    const [key, version, extra] = ref.split(':')
    const actor = parsed.data.find((a) => a.id === key)
    if (!actor || extra !== undefined) continue
    const stage = actor.stages?.find((s) => s.id === version)
    if (version !== undefined && !stage) continue
    const a = { ...actor, ...stage }
    notes.push(
      [a.name, a.age !== undefined && `${a.age}岁`, a.identity, a.hair, a.costume]
        .filter(Boolean)
        .join('，'),
    )
  }
  return notes.join('；')
}
