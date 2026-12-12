import { type EmbeddingProviderConfig, skillEmbeddingConfigFromEnv } from "@openclaude/storage";

import { selectGeminiPlatformKey } from "../gemini/geminiPlatformKey.js";
import { selectOpenAiPlatformKey } from "./openAiPlatformKey.js";

/**
 * Skill-embedding config: prefers Gemini gemini-embedding-2 (1536d), falls back
 * to OpenAI text-embedding-3-large (1024d), then DashScope text-embedding-v4.
 */
export async function resolvePlatformSkillEmbeddingConfig(): Promise<EmbeddingProviderConfig> {
  const [geminiApiKey, openAiApiKey] = await Promise.all([
    selectGeminiPlatformKey("skill-embed"),
    selectOpenAiPlatformKey("skill-embed"),
  ]);
  return skillEmbeddingConfigFromEnv(process.env, { geminiApiKey, openAiApiKey });
}
