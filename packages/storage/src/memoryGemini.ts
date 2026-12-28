import { redactText } from '@openclaude/kernel'
import { GeminiEmbeddingProvider } from './embedding.js'
import { scanMemoryContent } from './memoryShared.js'
import {
  configFromEnv, GEMINI_EMBEDDING_2_MODEL, GEMINI_EMBEDDING_2_DIMENSIONS,
  GEMINI_EMBEDDING_BASE_URL, GEMINI_EMBEDDING_BATCH_SIZE,
} from './embeddingSettings.js'

type Env = Readonly<NodeJS.ProcessEnv>

export function isPersonalMemoryRuntime(env: Env = process.env) {
  return env.OC_SELFHOST_ENGINE_LOCAL_TURNS === '1'
}

/** Only the provider assigned by the sandbox supervisor. Never borrow a
 * developer key, the process singleton or a different session's credentials. */
export function memoryGeminiProvider(env: Env = process.env): GeminiEmbeddingProvider | null {
  if (!isPersonalMemoryRuntime(env) || env.EMBEDDING_PROVIDER !== 'gemini' ||
    !env.EMBEDDING_API_KEY?.trim() || env.OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC === '0') return null
  try {
    const cfg = configFromEnv(env)
    if (cfg.model !== GEMINI_EMBEDDING_2_MODEL || cfg.dimensions !== GEMINI_EMBEDDING_2_DIMENSIONS ||
      cfg.baseUrl !== GEMINI_EMBEDDING_BASE_URL) return null
    return new GeminiEmbeddingProvider({
      ...cfg, batchSize: Math.min(cfg.batchSize ?? GEMINI_EMBEDDING_BATCH_SIZE, GEMINI_EMBEDDING_BATCH_SIZE),
    })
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
