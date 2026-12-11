/**
 * Engine registry fail-closed 测试(M0 → M1a 更新)。
 *
 * 锁三层语义:
 *   1. resolveEngine 单一权威:GPT-5.6 三型号 → 'codex'
 *      + codex-native provider 显式 pin(runnerKind 仅接受缺省/'app-server',
 *      'exec'/未知 fail-closed);其余 → 'ccb'。
 *   2. createEngine 对未注册 engine fail-closed 抛错(用假 engine id 锁语义 ——
 *      M1a 起 'codex' 已注册)。
 *   3. getOrCreate:codex-native / GPT-5.6 → 'codex' adapter;runnerKind 'exec'
 *      仍 fail-closed。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/engineRegistry.test.ts
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  createEngine,
  registeredEngines,
  resolveEngine,
  type EngineCreateOpts,
} from "../engine/registry.js";
// side-effect:注册 'ccb' / 'codex' / 'grok' factory(与 sessionManager 的注册路径一致)。
import "../engine/ccbAdapter.js";
import "../engine/codexAdapter.js";
import "../engine/grokAdapter.js";
import { SessionManager } from "../sessionManager.js";
import { CURSOR_ENGINE_MODEL_IDS, PI_ENGINE_MODEL_IDS, ZCODE_ENGINE_MODEL_IDS } from "@openclaude/protocol";
import "../engine/zcodeAdapter.js";
import "../engine/piAdapter.js";
import type { OpenClaudeConfig, AgentDef } from "@openclaude/storage";

function makeConfigStub(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: "127.0.0.1", port: 0, accessToken: "" },
    auth: { mode: "subscription", claudeCodePath: "" },
    sessions: { dbPath: "" },
    defaults: { model: "glm-5.2" },
  } as unknown as OpenClaudeConfig;
}

function minimalCreateOpts(): EngineCreateOpts {
  return {
    sessionKey: "agent:main:webchat:dm:reg-peer",
    agentId: "main",
    agentBaseDir: "/tmp",
    config: makeConfigStub(),
  } as EngineCreateOpts;
}

describe("resolveEngine", () => {
  test("默认/普通模型 → 'ccb'", () => {
    assert.equal(resolveEngine(undefined, { id: "main" }), "ccb");
    assert.equal(resolveEngine("glm-5.2", { id: "main" }), "ccb");
    assert.equal(
      resolveEngine("deepseek-v4-pro", { id: "x", provider: "deepseek" }),
      "ccb",
    );
  });

  test("GPT-5.6 三型号 → 'codex'(任意 agent,无需 provider pin);GPT-5.5 已移除", () => {
    for (const model of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
      assert.equal(resolveEngine(model, { id: "main" }), "codex");
    }
    assert.equal(resolveEngine("gpt-5.5", { id: "main" }), "ccb");
  });

  test("Grok Build → 'grok'(任意 agent,由模型权威决定)", () => {
    assert.equal(resolveEngine("grok-build", { id: "main" }), "grok");
  });

  test("Cursor allowlist → 'cursor';参数化伪模型不进入 Cursor", () => {
    for (const model of CURSOR_ENGINE_MODEL_IDS) {
      assert.equal(resolveEngine(model, { id: "main" }), "cursor");
    }
    assert.equal(resolveEngine("cursor-auto --force", { id: "main" }), "ccb");
    assert.equal(resolveEngine("gpt-5.3-codex", { id: "main" }), "ccb");
  });

  test("ZCode experimental allowlist → 'zcode';参数化伪模型不进入 ZCode", () => {
    for (const model of ZCODE_ENGINE_MODEL_IDS) {
      assert.equal(resolveEngine(model, { id: "main" }), "zcode");
    }
    assert.equal(resolveEngine("zcode-experimental --yolo", { id: "main" }), "ccb");
    assert.equal(resolveEngine("zai/glm-5.1", { id: "main" }), "ccb");
  });

  test("Pi allowlist → 'pi';非白名单不进入 Pi", () => {
    for (const model of PI_ENGINE_MODEL_IDS) {
      assert.equal(resolveEngine(model, { id: "main" }), "pi");
    }
    assert.equal(resolveEngine("pi-gemini-4-neon --extra", { id: "main" }), "ccb");
  });

  test("codex-native provider 显式 pin → 'codex'(runnerKind 缺省/app-server)", () => {
    assert.equal(resolveEngine("gpt-5.6-sol", { id: "codex", provider: "codex-native" }), "codex");
    assert.equal(
      resolveEngine("gpt-5.6-terra", {
        id: "codex",
        provider: "codex-native",
        runnerKind: "app-server",
      }),
      "codex",
    );
  });

  test("codex-native + runnerKind 'exec'/未知 → fail-closed 抛错", () => {
    assert.throws(
      () =>
        resolveEngine("gpt-5.6-sol", {
          id: "codex",
          provider: "codex-native",
          runnerKind: "exec",
        }),
      /fail-closed/,
    );
    assert.throws(
      () =>
        resolveEngine("gpt-5.6-sol", {
          id: "codex",
          provider: "codex-native",
          runnerKind: "weird" as AgentDef["runnerKind"],
        }),
      /fail-closed/,
    );
  });
});

describe("createEngine fail-closed", () => {
  test("'ccb' 已注册,factory 返回 engineId='ccb' 的 adapter", () => {
    assert.ok(registeredEngines().includes("ccb"));
    const adapter = createEngine("ccb", minimalCreateOpts());
    assert.equal(adapter.engineId, "ccb");
    assert.equal(adapter.capabilities.billingMode, "proxy");
    assert.equal(adapter.capabilities.resumeKind, "ccb-session");
  });

  test("M1a:'codex' 已注册,factory 返回 engineId='codex' 的 adapter", () => {
    assert.ok(registeredEngines().includes("codex"));
    const adapter = createEngine("codex", minimalCreateOpts());
    assert.equal(adapter.engineId, "codex");
    assert.equal(adapter.capabilities.billingMode, "engine-reported");
    assert.equal(adapter.capabilities.resumeKind, "codex-thread");
    assert.equal(adapter.capabilities.needsServerRequestId, true);
  });

  test("'grok' 已注册且使用 engine-reported 计费与原生 session 续传", () => {
    assert.ok(registeredEngines().includes("grok"));
    const adapter = createEngine("grok", minimalCreateOpts());
    assert.equal(adapter.engineId, "grok");
    assert.equal(adapter.capabilities.billingMode, "engine-reported");
    assert.equal(adapter.capabilities.resumeKind, "grok-session");
    assert.equal(adapter.capabilities.needsServerRequestId, true);
  });

  test("'zcode' 已注册且使用 external 计费与原生 session 续传", () => {
    assert.ok(registeredEngines().includes("zcode"));
    const adapter = createEngine("zcode", minimalCreateOpts());
    assert.equal(adapter.engineId, "zcode");
    assert.equal(adapter.capabilities.billingMode, "external");
    assert.equal(adapter.capabilities.resumeKind, "zcode-session");
    assert.equal(adapter.capabilities.needsServerRequestId, true);
  });

  test("'pi' 已注册且使用 external 计费、原生多模态与 RPC handoff 压缩", () => {
    assert.ok(registeredEngines().includes("pi"));
    const adapter = createEngine("pi", minimalCreateOpts());
    assert.equal(adapter.engineId, "pi");
    assert.equal(adapter.capabilities.billingMode, "external");
    assert.equal(adapter.capabilities.resumeKind, "pi-session");
    assert.equal(adapter.capabilities.needsServerRequestId, true);
    assert.equal(adapter.capabilities.multimodalInput, "native");
    assert.equal(adapter.capabilities.supportsNativeCompact, true);
    assert.equal(adapter.capabilities.nativeCompactMode, "rpc_handoff");
  });

  test("未注册 engine → 抛错(fail-closed 语义,假 engine id 锁死)", () => {
    assert.throws(() => createEngine("no-such-engine", minimalCreateOpts()), /fail-closed/);
  });
});

describe("getOrCreate engine 路由(M1a)", () => {
  test("codex-native agent → 'codex' adapter session(旧硬闸解除)", async () => {
    const sm = new SessionManager(makeConfigStub());
    const session = await sm.getOrCreate({
      sessionKey: "agent:codex:webchat:dm:gate-peer",
      agent: { id: "codex", provider: "codex-native", model: "gpt-5.6-sol" } as AgentDef,
      channel: "webchat",
      peerId: "gate-peer",
    });
    assert.equal(session.runner.engineId, "codex");
    assert.equal(session.providerTag, "codex");
  });

  test("普通 agent + inbound model gpt-5.6-terra → 'codex' adapter session", async () => {
    const sm = new SessionManager(makeConfigStub());
    const session = await sm.getOrCreate({
      sessionKey: "agent:main:webchat:dm:gate-peer-gpt",
      agent: { id: "main", model: "glm-5.2" } as AgentDef,
      channel: "webchat",
      peerId: "gate-peer-gpt",
      model: "gpt-5.6-terra",
    });
    assert.equal(session.runner.engineId, "codex");
    assert.equal(session.providerTag, "codex");
    assert.equal(session.model, "gpt-5.6-terra");
  });

  test("普通 agent + inbound model grok-build → 'grok' adapter session", async () => {
    const sm = new SessionManager(makeConfigStub());
    const session = await sm.getOrCreate({
      sessionKey: "agent:main:webchat:dm:gate-peer-grok",
      agent: { id: "main", model: "glm-5.2" } as AgentDef,
      channel: "webchat",
      peerId: "gate-peer-grok",
      model: "grok-build",
    });
    assert.equal(session.runner.engineId, "grok");
    assert.equal(session.providerTag, "grok");
    assert.equal(session.model, "grok-build");
  });

  test("普通 agent + inbound model zcode-experimental → 'zcode' adapter session", async () => {
    const sm = new SessionManager(makeConfigStub());
    const session = await sm.getOrCreate({
      sessionKey: "agent:main:webchat:dm:gate-peer-zcode",
      agent: { id: "main", model: "glm-5.2" } as AgentDef,
      channel: "webchat",
      peerId: "gate-peer-zcode",
      model: "zcode-experimental",
    });
    assert.equal(session.runner.engineId, "zcode");
    assert.equal(session.providerTag, "zcode");
    assert.equal(session.model, "zcode-experimental");
  });

  test("codex-native + runnerKind 'exec' → getOrCreate 仍 fail-closed 抛错", async () => {
    const sm = new SessionManager(makeConfigStub());
    await assert.rejects(
      sm.getOrCreate({
        sessionKey: "agent:codex:webchat:dm:gate-peer-exec",
        agent: {
          id: "codex",
          provider: "codex-native",
          model: "gpt-5.6-sol",
          runnerKind: "exec",
        } as AgentDef,
        channel: "webchat",
        peerId: "gate-peer-exec",
      }),
      /fail-closed/,
    );
  });

  test("普通 agent → 正常构造 'ccb' adapter session", async () => {
    const sm = new SessionManager(makeConfigStub());
    const session = await sm.getOrCreate({
      sessionKey: "agent:main:webchat:dm:gate-peer-2",
      agent: { id: "main", model: "glm-5.2" } as AgentDef,
      channel: "webchat",
      peerId: "gate-peer-2",
    });
    assert.equal(session.runner.engineId, "ccb");
    assert.equal(session.providerTag, "ccb");
  });
});
