/**
 * OCV5-1155 Wave 3 §4.3 — v3supervisor container env smooth stripping (Phase 3.1 / 3.2)
 * and retirement of OC_SELFHOST_CC5_T1555U_ENABLED / OC_SELFHOST_CC5_T1555U_TEST_UID.
 *
 * Run: node --import tsx --test packages/commercial/src/__tests__/v3SupervisorHotEnvStrip.test.ts
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  HOT_STRIPPABLE_CONTAINER_ENV_KEYS,
  HOT_STRIPPABLE_CONTAINER_ENV_KEY_SET,
  STRIP_HOT_CONTAINER_ENV_FLAG,
  appendModelAuthorityContainerEnv,
  isStripHotContainerEnvEnabledFromEnv,
  stripHotContainerEnv,
} from "../agent-sandbox/v3supervisor/containerEnv.js";

/** Exact 43 permanent L0 boot/identity/secret/path/tuple anchors from wave-1-3-plan.md §4.3. */
const PERMANENT_L0_CONTAINER_ENV_KEYS = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_MAX_RETRIES",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_CONFIG_DIR",
  "EMBEDDING_API_KEY",
  "EMBEDDING_BASE_URL",
  "EMBEDDING_DIMENSIONS",
  "EMBEDDING_MODEL",
  "EMBEDDING_PROVIDER",
  "OC_BRIDGE_NONCE",
  "OC_CODEX_BASE_URL",
  "OC_CODEX_DISABLE_RESPONSE_STORAGE",
  "OC_CODEX_MODEL_PROVIDER",
  "OC_CODEX_PREFERRED_AUTH_METHOD",
  "OC_CODEX_PROVIDER_NAME",
  "OC_CODEX_WIRE_API",
  "OC_CONTAINER_ID",
  "OC_MODEL_AUTHORITY",
  "OC_PLATFORM_BUNDLE_REV",
  "OC_RUNTIME_CURRENT_DIR",
  "OC_RUNTIME_MOUNT_MODE",
  "OC_RUNTIME_RELEASES_DIR",
  "OC_SEED_DEFAULT_CRON",
  "OC_SELFHOST_REMOTE_POOL_V4_UID",
  "OC_USER_ID",
  "OC_USER_ROLE",
  "OC_USER_TZ",
  "OC_V3_TRUSTED_FILE_SERVE",
  "OPENCLAUDE_BASELINE_SKILLS_DIR",
  "OPENCLAUDE_CCB_HTTPS_PROXY",
  "OPENCLAUDE_CCB_NO_PROXY",
  "OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC",
  "OPENCLAUDE_DEFAULT_WORKSPACE",
  "OPENCLAUDE_INBOUND_NONCE",
  "OPENCLAUDE_PLATFORM_PROMPTS_DIR",
  "OPENCLAUDE_TRUST_BRIDGE_IP",
  "OPENCLAUDE_USER_SKILLS_DIR",
  "OPENCLAUDE_V3_CONTAINER_TOKEN",
  "OPENCLAUDE_V3_MASTER_BASE_URL",
  "OPENCLAUDE_WEB_CONTEXT_BIN",
  "USE_BUILTIN_RIPGREP",
] as const;

describe("v3supervisor containerEnv Wave 3 hot-env stripping & retirement", () => {
  test("HOT_STRIPPABLE_CONTAINER_ENV_KEYS contains exactly 40 unique keys and zero overlap with 43 L0 anchors", () => {
    assert.equal(PERMANENT_L0_CONTAINER_ENV_KEYS.length, 43);
    assert.equal(HOT_STRIPPABLE_CONTAINER_ENV_KEYS.length, 40);
    assert.equal(HOT_STRIPPABLE_CONTAINER_ENV_KEY_SET.size, 40);

    for (const l0Key of PERMANENT_L0_CONTAINER_ENV_KEYS) {
      assert.equal(
        HOT_STRIPPABLE_CONTAINER_ENV_KEY_SET.has(l0Key),
        false,
        `L0 anchor ${l0Key} must NEVER be in HOT_STRIPPABLE_CONTAINER_ENV_KEYS`,
      );
    }
  });

  test("Phase 3.1 default preserves all 40 hot keys; Phase 3.2 (OC_V3_STRIP_HOT_CONTAINER_ENV=1) strips only the 40 hot keys and preserves all 43 L0 anchors", () => {
    const assembled = [
      ...PERMANENT_L0_CONTAINER_ENV_KEYS.map((k) => `${k}=keep`),
      ...HOT_STRIPPABLE_CONTAINER_ENV_KEYS.map((k) => `${k}=1`),
      "OC_MODEL_AUTHORITY_KEYRING=k1:abc",
    ];

    assert.equal(isStripHotContainerEnvEnabledFromEnv({}), false);
    assert.equal(isStripHotContainerEnvEnabledFromEnv({ [STRIP_HOT_CONTAINER_ENV_FLAG]: "0" }), false);
    assert.equal(isStripHotContainerEnvEnabledFromEnv({ [STRIP_HOT_CONTAINER_ENV_FLAG]: "1" }), true);

    // Phase 3.1 (default): dual-compat retains all entries
    const phase31 = stripHotContainerEnv(assembled, {});
    assert.equal(phase31.length, assembled.length);
    assert.ok(phase31.includes("OC_PROMPT_QUEUE_V1=1"));
    assert.ok(phase31.includes("OPENCLAUDE_DELEGATE_MAX_CONCURRENT=1"));
    assert.ok(phase31.includes("LOSSLESS_TURN_TAPE_RUNTIME_BATCHING=1"));

    // Phase 3.2 (strip enabled): all 44 hot keys removed; all 43 L0 anchors + keyring preserved
    const phase32 = stripHotContainerEnv(assembled, { [STRIP_HOT_CONTAINER_ENV_FLAG]: "1" });
    assert.equal(phase32.length, PERMANENT_L0_CONTAINER_ENV_KEYS.length + 1);
    for (const l0Key of PERMANENT_L0_CONTAINER_ENV_KEYS) {
      assert.ok(phase32.includes(`${l0Key}=keep`), `L0 anchor ${l0Key} must be preserved`);
    }
    assert.ok(phase32.includes("OC_MODEL_AUTHORITY_KEYRING=k1:abc"));
    for (const hotKey of HOT_STRIPPABLE_CONTAINER_ENV_KEYS) {
      assert.equal(
        phase32.some((e) => e.startsWith(`${hotKey}=`)),
        false,
        `hot key ${hotKey} must be stripped in Phase 3.2`,
      );
    }
  });

  test("appendModelAuthorityContainerEnv never emits retired OC_SELFHOST_CC5_T1555U_* keys", () => {
    const env: string[] = [];
    appendModelAuthorityContainerEnv(env, {
      modelAuthority: {
        keyringEnvAssignment: "OC_MODEL_AUTHORITY_KEYRING=ring1",
        required: true,
        auxModels: ["claude-haiku-4-5"],
      },
      uid: 912,
      promptQueueEnabled: false,
      cc5Prepared: {
        mountSource: "/run/cc5",
        containerDbId: "7",
      } as never,
      cc5KeyringAssignment: undefined,
      selfhostEngineLocalTurns: undefined,
      advisorOpenEnginesRaw: undefined,
    });
    assert.ok(env.includes("OC_SELFHOST_REMOTE_POOL_V4_ENABLED=1"));
    assert.ok(env.includes("OC_SELFHOST_REMOTE_POOL_V4_UID=912"));
    assert.equal(env.some((e) => e.startsWith("OC_SELFHOST_CC5_T1555U_")), false);
  });
});
