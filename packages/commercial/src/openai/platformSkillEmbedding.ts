import { type EmbeddingProviderConfig, skillEmbeddingConfigFromEnv } from "@openclaude/storage";

import { selectGeminiPlatformKey } from "../gemini/geminiPlatformKey.js";
import { selectOpenAiPlatformKey } from "./openAiPlatformKey.js";

const EMBED_KEY_ROTATE_WINDOW_MS = 5 * 60_000;

/**
 * Skill-embedding config: prefers Gemini gemini-embedding-2 (1536d), falls back
 * to OpenAI text-embedding-3-large (1024d), then DashScope text-embedding-v4.
 *
 * Uses a 5-minute sticky bucket so stateless embedding requests spread across
 * multiple keys in `platform-gemini` / `platform-openai` while keeping the
 * singleton provider stable within each window.
 */
export async function resolvePlatformSkillEmbeddingConfig(): Promise<EmbeddingProviderConfig> {
  const sticky = `skill-embed:${Math.floor(Date.now() / EMBED_KEY_ROTATE_WINDOW_MS)}`;
  const [geminiApiKey, openAiApiKey] = await Promise.all([
    selectGeminiPlatformKey(sticky),
    selectOpenAiPlatformKey(sticky),
  ]);
  return skillEmbeddingConfigFromEnv(process.env, { geminiApiKey, openAiApiKey });
}
