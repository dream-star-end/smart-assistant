import { redactText } from '@openclaude/kernel'
import { GeminiEmbeddingProvider } from './embedding.js'
import { scanMemoryContent } from './memoryShared.js'
import { personalMemoryEmbeddingConfig } from './embeddingSettings.js'

export { isPersonalMemoryRuntime } from './embeddingSettings.js'

/** Only the provider assigned by the sandbox supervisor. Never borrow a
 * developer key, the process singleton or a different session's credentials. */
export function memoryGeminiProvider(env?: Readonly<NodeJS.ProcessEnv>): GeminiEmbeddingProvider | null {
  try {
    const cfg = personalMemoryEmbeddingConfig(env)
    return cfg ? new GeminiEmbeddingProvider(cfg) : null
  } catch {
    return null
  }
}

// Drop the entire unit rather than changing the meaning of a sensitive note.
// Authority, pause, expiry and source checks belong to the retrieval boundary.
export function canEmbedMemoryText(text: string) {
  return !!text.trim() && scanMemoryContent(text).ok && redactText(text, text.length) === text &&
    !/(?:密码|口令|验证码|密钥|私钥|令牌|(?:access|refresh)[_-]?token|password|api[_ -]?key)\s*[:：=是]\s*\S/iu.test(text)
}
