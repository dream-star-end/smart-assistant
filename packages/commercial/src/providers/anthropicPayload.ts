import type { Persona } from "../account-pool/persona.js";

/** 上游 endpoint。可被 deps 覆盖(测试)。 */
export const DEFAULT_UPSTREAM_ENDPOINT = "https://api.anthropic.com/v1/messages";

/**
 * 把 Persona 转成 HTTP header 名/值 pairs(kebab-case),供 buildSafeUpstreamHeaders 注入。
 *
 * 返回数组而非 Record 是因为 headers Map 通常 case-insensitive,顺序也无关;
 * 调用方用 .set() / Headers.append() 写入即可。
 */
export function personaToHeaderPairs(p: Persona): ReadonlyArray<[string, string]> {
  return [
    ['user-agent', p.user_agent],
    ['x-stainless-arch', p.x_stainless_arch],
    ['x-stainless-lang', p.x_stainless_lang],
    ['x-stainless-os', p.x_stainless_os],
    ['x-stainless-package-version', p.x_stainless_package_version],
    ['x-stainless-runtime', p.x_stainless_runtime],
    ['x-stainless-runtime-version', p.x_stainless_runtime_version],
    ['x-stainless-retry-count', p.x_stainless_retry_count],
    ['accept-language', p.accept_language],
  ]
}

/**
 * v3 反关联根治 — 把账号绑定的 persona 注入 safeHeaders。
 *
 * 调用方:applyUpstreamAuth(upstream.ts)— 持有 PickResult.persona,
 * 在写完 Authorization / anthropic-beta 后调一次,把 stainless 系列头按账号差异化。
 *
 * 行为:
 *   - persona == null:noop(0073 后 0074 NOT NULL 前的窗口 / 测试 mock 场景)
 *   - persona 合法:in-place 写入 9 个键值对(user-agent / x-stainless-* / accept-language)
 *
 * 注意:**不**校验 persona 形状 — 调用方 PickResult.persona 已经走过 0074 CHECK + store
 * 层 schema(0074 后)/runtime assertPersona(必要时)校验。本函数仅做无副作用的 spread。
 */
export function injectPersonaHeaders(
  safeHeaders: Record<string, string>,
  persona: Persona | null,
): void {
  if (persona === null) return;
  // 直接 spread —— PersonaToHeaderPairs 已转 kebab-case,这里只 mutate 入参 map
  for (const [k, v] of personaToHeaderPairs(persona)) {
    safeHeaders[k] = v;
  }
}

/**
 * thinking / redacted_thinking block 的 opaque 字段最小启发式长度。
 *
 * **这不是 signature 校验** —— 网关无 HMAC 密钥,无法验证 Anthropic signature
 * 的真实性。本阈值仅用于挡住"明显损坏"的形态(空字符串、缺失、明显截断的伪
 * 值),典型来源:CCB(claude-code-best)`services/api/claude.ts` 在 stream
 * 起步时把 signature 初始化为空串(`signature: ''`),如果上游(例如 DeepSeek
 * anthropic-兼容端点)不发 `signature_delta` 事件,CCB 就把空串持久化进 history。
 *
 * 长但伪造的 signature(例如 DeepSeek 主动塞了 64 字节假签名)本规则**挡不住**,
 * 那种情况 Anthropic 上游会自行拒绝。这是网关层的固有局限,不打算在此模拟
 * 签名学验证。
 */
const MIN_THINKING_OPAQUE_LEN = 16;

/**
 * 在转发到 Anthropic 上游前,从 messages history 里剔除"明显损坏"的 thinking /
 * redacted_thinking block。
 *
 * 触发场景(已观测,日志全量 89 次):用户在同一会话先用 DeepSeek 模型,然后切
 * 回 Claude。CCB 把 DeepSeek 兼容端点回的 assistant message 整条存进 history,
 * 其中 thinking block 的 `signature` 字段是 CCB 默认初始化的空串(DeepSeek 不
 * 可能签 Anthropic HMAC)。CCB 重发整段 history 给 Anthropic,Anthropic 校验
 * 第一条 assistant message 的 thinking signature → 400 invalid_request_error
 * "Invalid signature in thinking block"。
 *
 * 规则(只动 `role === "assistant"` 的 message):
 *   - thinking          : 要求 `signature` 是非空字符串且长度 >= MIN_THINKING_OPAQUE_LEN
 *   - redacted_thinking : 要求 `data` 是非空字符串且长度 >= MIN_THINKING_OPAQUE_LEN
 *   - 其它 type 原样保留
 *   - 一条 assistant message 的 content 在 sanitize 后变空 → 替换为
 *     `[{ type: "text", text: "[thinking block removed]" }]`(Anthropic 拒空
 *     content 数组,且 messages 必须 user/assistant 交替,直接整条删除会触发
 *     另一类 400)
 *
 * **不做的事**:
 *   - 不对 user message 做处理(只清 assistant 历史)
 *   - 不验 signature 真实性(网关无 HMAC 密钥;长伪造由 Anthropic 自拒)
 *   - 不递归进 tool_result / image / 其它 block 内部
 *
 * 性能:大多数 message 走 fast-path 直返原引用;仅在某条 message 实际被改时
 * 才克隆该 message 与外层数组。原 messages 数组与原 message 对象不被 mutate
 * (调用方在 sanitize 后还会读 body / estimateInputTokens 等)。
 */
export function stripMalformedThinkingBlocks(messages: unknown[]): {
  messages: unknown[];
  thinkingStripped: number;
  redactedThinkingStripped: number;
} {
  let thinkingStripped = 0;
  let redactedThinkingStripped = 0;
  let outer: unknown[] | null = null;

  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isRecord(msg)) continue;
    if (msg.role !== "assistant") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;

    let kept: unknown[] | null = null;
    for (let j = 0; j < content.length; j++) {
      const block = content[j];
      let drop = false;
      if (isRecord(block)) {
        if (block.type === "thinking") {
          const sig = block.signature;
          if (typeof sig !== "string" || sig.length < MIN_THINKING_OPAQUE_LEN) {
            drop = true;
            thinkingStripped++;
          }
        } else if (block.type === "redacted_thinking") {
          const data = block.data;
          if (typeof data !== "string" || data.length < MIN_THINKING_OPAQUE_LEN) {
            drop = true;
            redactedThinkingStripped++;
          }
        }
      }
      if (drop) {
        if (kept === null) kept = content.slice(0, j);
      } else if (kept !== null) {
        kept.push(block);
      }
    }

    if (kept === null) continue; // 此 message 未改

    // content 全被剔除 → 占位非空 text(空字符串 Anthropic 也可能拒)
    if (kept.length === 0) {
      kept = [{ type: "text", text: "[thinking block removed]" }];
    }
    const newMsg = { ...msg, content: kept };
    if (outer === null) outer = messages.slice();
    outer[i] = newMsg;
  }

  return {
    messages: outer ?? messages,
    thinkingStripped,
    redactedThinkingStripped,
  };
}
