// The public schema and the handler share the same limits. Deferred tool
// wrappers may bypass schema validation, so untrusted arguments are rechecked.
export const skillLearnFields = {
  name: { type: 'string', maxLength: 64 },
  description: { type: 'string', maxLength: 256 },
  body: { type: 'string', maxLength: 6000 },
  verification: { type: 'string', maxLength: 512 },
} as const

export type SkillLearnArgs = Record<keyof typeof skillLearnFields, string>

export function isSkillLearnArgs(raw: unknown): raw is SkillLearnArgs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const fields = raw as Record<string, unknown>
  if (Object.keys(fields).length !== Object.keys(skillLearnFields).length) return false
  for (const [key, limit] of Object.entries(skillLearnFields)) {
    const value = fields[key]
    if (!Object.hasOwn(fields, key) || typeof value !== 'string' || value.length > limit.maxLength || !value.trim()) return false
  }
  return !/^(?:已?(?:成功|通过|完成|验证|测试通过)|ok|pass(?:ed)?|success(?:ful)?|done)[。！!.]*$/i
    .test((fields.verification as string).trim())
}
