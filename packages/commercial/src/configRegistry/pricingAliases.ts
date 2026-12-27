import { STATIC_KEY_PROVIDERS } from "@openclaude/protocol";
import { ANTHROPIC_PRICING_MODEL_IDS } from "../platformDefaults.js";

/**
 * 把 Anthropic firstParty 模型 ID 归一化成 DB 里存的 canonical 短名。
 * 例:`claude-haiku-4-5-20251001` → `claude-haiku-4-5`。
 *
 * 匹配规则:`name === id || name.startsWith(id + "-")`,即严格精确或带 `-`
 * 分隔的任意后缀(包括日期 `-20251001`、修饰 `-thinking` 等 firstParty 形式)。
 * **不用 `includes()`**:网关是边界层,要拒绝 `my-claude-opus-4-1-finetune`
 * 这类前缀垃圾输入被误匹配。
 *
 * 未识别(非 4.x 系列 / 未列入)→ 原样返回,让上层 `get()` 自然 miss → null。
 *
 * 静态 key provider(minimax/ark)的归一委托给 @openclaude/protocol 注册表 canonicalizeForPricing:
 * minimax→"MiniMax-M3"、ark(glm-5.1)→"glm-5.1";deepseek 恒返回 null(原样透传,与历史一致 — deepseek
 * 不在 DB canonical 短名表里,靠原样 model_id 直查)。新增静态 provider 零改本函数。
 */
export function canonicalizeModelId(modelId: string): string {
  for (const provider of STATIC_KEY_PROVIDERS) {
    const canonical = provider.canonicalizeForPricing(modelId);
    if (canonical) return canonical;
  }
  const name = modelId.toLowerCase();
  return ANTHROPIC_PRICING_MODEL_IDS.find((id) => name === id || name.startsWith(`${id}-`)) ?? modelId;
}
