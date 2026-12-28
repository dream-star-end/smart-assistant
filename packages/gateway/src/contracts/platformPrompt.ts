// Process-local provider bindings shared by platform startup and prompt composition.
// Resolve on every render so uninstalling one provider never invalidates the other.
export interface PromptSlot {
  name: string
  content: string
  /** Inline SKILLS: authority digest, not rendered text or heat order. */
  skillAuthoritySha256?: string
}

export const PROMPT_SESSION_CONTEXT_MARKER = '<!-- oc:session-context -->'
export const INTELLIGENT_UI_SLOT = 'INTELLIGENT_UI'
export const USER_PROFILE_INJECT_MAX_CHARS = 0

export interface ModelHintResult {
  id: string
  text: string
}
export type ModelHintProvider = (modelId: string) => ModelHintResult | null | undefined

let _modelHintProvider: ModelHintProvider | null = null

/**
 * 注入/清除 model hint provider。
 * - commercial 启动时调一次注入;shutdown 时调 setModelHintProvider(null) 清理。
 * - 测试中务必在 afterEach 里 setModelHintProvider(null),避免 cross-test 污染。
 */
export function setModelHintProvider(p: ModelHintProvider | null): void {
  _modelHintProvider = p
}

export type LiteratureSkillProvider = () => Promise<PromptSlot | null>

let _literatureSkillProvider: LiteratureSkillProvider | null = null

/**
 * 注入/清除 literature skill provider。
 * - commercial 启动时调一次;shutdown 时调 setLiteratureSkillProvider(null)。
 * - 测试 afterEach 务必 setLiteratureSkillProvider(null) 避免 cross-test 污染。
 */
export function setLiteratureSkillProvider(p: LiteratureSkillProvider | null): void {
  _literatureSkillProvider = p
}

export function modelHintProvider(): ModelHintProvider | null {
  return _modelHintProvider
}

export function literatureSkillProvider(): LiteratureSkillProvider | null {
  return _literatureSkillProvider
}
