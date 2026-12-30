/**
 * Master → agent-sandbox env for local semantic core-memory recall.
 *
 * Missing keys are skipped so we never inject KEY=undefined. Priority order:
 * 1. Gemini key configured → gemini-embedding-2 at 1536 dimensions (batch size
 *    follows the Gemini default unless EMBEDDING_BATCH_SIZE is explicitly set).
 * 2. OpenAI key configured → text-embedding-3-large at 1024 dimensions (batch
 *    size follows the OpenAI default unless EMBEDDING_BATCH_SIZE is set).
 * 3. Neither configured → historical DashScope pin (EMBEDDING_BATCH_SIZE=10).
 *
 * When `opts` includes `geminiApiKey` or `openAiApiKey`, that value is the only
 * authority for that provider. Explicit null or blank means the service pool
 * has no usable key and must not be revived from GEMINI_API_KEY /
 * OPENAI_API_KEY. The env key is read only when the override is omitted.
 * Persistent archival/session vectors are rebuilt on model change inside the
 * vector store; this env still names the model the new process will embed with.
 */

import { embeddingInputs } from "../configRegistry/embeddingSettings.js";
import {
  GEMINI_EMBEDDING_2_DIMENSIONS,
  GEMINI_EMBEDDING_2_MODEL,
  GEMINI_EMBEDDING_BASE_URL,
  OPENAI_EMBEDDING_BASE_URL,
  OPENAI_LARGE_EMBEDDING_DIMENSIONS,
  OPENAI_LARGE_EMBEDDING_MODEL,
  defaultEmbeddingBatchSize,
} from "@openclaude/storage";

export const CORE_MEMORY_EMBEDDING_FORWARD_KEYS = [
  "EMBEDDING_PROVIDER",
  "EMBEDDING_MODEL",
  "EMBEDDING_DIMENSIONS",
  "EMBEDDING_API_KEY",
  "EMBEDDING_BASE_URL",
] as const;

function cleanApiKey(value: string | null | undefined): string {
  const key = (value ?? "").trim();
  if (!key || /[\r\n\0]/.test(key)) return "";
  return key;
}

function resolveBatchSize(sourceEnv: NodeJS.ProcessEnv, baseUrl: string): string {
  const explicitBatch = sourceEnv.EMBEDDING_BATCH_SIZE?.trim();
  return explicitBatch && /^\d+$/.test(explicitBatch) && Number(explicitBatch) > 0
    ? explicitBatch
    : String(defaultEmbeddingBatchSize(baseUrl));
}

export interface CoreMemoryEmbeddingEnvOptions {
  memoryPool?: boolean;
  geminiApiKey?: string | null;
  openAiApiKey?: string | null;
}

export function buildCoreMemoryEmbeddingContainerEnv(
  sourceEnv: NodeJS.ProcessEnv = embeddingInputs(),
  opts: CoreMemoryEmbeddingEnvOptions = {},
): string[] {
  const pooled = opts.memoryPool === true;
  const geminiKey = pooled ? "" : Object.prototype.hasOwnProperty.call(opts, "geminiApiKey")
    ? cleanApiKey(opts.geminiApiKey)
    : cleanApiKey(sourceEnv.GEMINI_API_KEY);
  if (pooled || geminiKey) {
    const batch = resolveBatchSize(sourceEnv, GEMINI_EMBEDDING_BASE_URL);
    return [
      "EMBEDDING_PROVIDER=gemini",
      `EMBEDDING_MODEL=${GEMINI_EMBEDDING_2_MODEL}`,
      `EMBEDDING_DIMENSIONS=${GEMINI_EMBEDDING_2_DIMENSIONS}`,
      `EMBEDDING_BASE_URL=${GEMINI_EMBEDDING_BASE_URL}`,
      pooled ? "OC_MEMORY_GEMINI_POOL=1" : `EMBEDDING_API_KEY=${geminiKey}`,
      `EMBEDDING_BATCH_SIZE=${batch}`,
      "OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC=1",
    ];
  }
  const openAiKey = Object.prototype.hasOwnProperty.call(opts, "openAiApiKey")
    ? cleanApiKey(opts.openAiApiKey)
    : cleanApiKey(sourceEnv.OPENAI_API_KEY);
  if (openAiKey) {
    const batch = resolveBatchSize(sourceEnv, OPENAI_EMBEDDING_BASE_URL);
    return [
      "EMBEDDING_PROVIDER=openai",
      `EMBEDDING_MODEL=${OPENAI_LARGE_EMBEDDING_MODEL}`,
      `EMBEDDING_DIMENSIONS=${OPENAI_LARGE_EMBEDDING_DIMENSIONS}`,
      `EMBEDDING_BASE_URL=${OPENAI_EMBEDDING_BASE_URL}`,
      `EMBEDDING_API_KEY=${openAiKey}`,
      `EMBEDDING_BATCH_SIZE=${batch}`,
      "OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC=1",
    ];
  }
  const out: string[] = [];
  for (const key of CORE_MEMORY_EMBEDDING_FORWARD_KEYS) {
    const value = sourceEnv[key]?.trim();
    if (value) out.push(`${key}=${value}`);
  }
  out.push("EMBEDDING_BATCH_SIZE=10");
  out.push("OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC=1");
  return out;
}

export function appendCoreMemoryEmbeddingEnv(
  env: string[],
  opts: CoreMemoryEmbeddingEnvOptions = {},
): void {
  env.push(...buildCoreMemoryEmbeddingContainerEnv(undefined, opts));
}
