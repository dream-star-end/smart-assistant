/** Called only for the master-to-sandbox embedding projection. Retain source
 * identity and read lazily: an explicit provider key (including null) must
 * suppress the corresponding process fallback, even when it would throw. */
export function embeddingInputs(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    get GEMINI_API_KEY() { return env.GEMINI_API_KEY },
    get OPENAI_API_KEY() { return env.OPENAI_API_KEY },
    get EMBEDDING_BATCH_SIZE() { return env.EMBEDDING_BATCH_SIZE },
    get EMBEDDING_PROVIDER() { return env.EMBEDDING_PROVIDER },
    get EMBEDDING_MODEL() { return env.EMBEDDING_MODEL },
    get EMBEDDING_DIMENSIONS() { return env.EMBEDDING_DIMENSIONS },
    get EMBEDDING_API_KEY() { return env.EMBEDDING_API_KEY },
    get EMBEDDING_BASE_URL() { return env.EMBEDDING_BASE_URL },
  }
}
