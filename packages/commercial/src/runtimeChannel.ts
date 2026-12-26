// Keep the historical import surface for master callers. Shared channel
// configuration and the channel-specific affinity key also serve egress.
export {
  type RuntimeChannel,
  codexBindingAffinityKey,
  getCodexAccountRuntimeChannel,
  getRuntimeChannel,
  isV5Channel,
} from "./configRegistry/runtimeChannel.js";

/**
 * docker 容器(按其 runtime_channel label)是否归当前实例 channel 管辖 —— 用于 orphan
 * reconcile 等 docker 侧扫描的【非对称】归属判定(存量 v3 容器在 slice 前创建、无 label):
 *   - v5 实例:仅 label==='v5' 的容器归 v5(不碰 v3 / 无 label)。
 *   - v3(及其它非 v5)实例:label!=='v5' 的都归它(含无 label 的存量 v3 容器,避免漏扫)。
 * 抽为纯函数 + 单测锁定,防回归(Codex P1a 审重点)。
 */
export function dockerContainerOwnedByChannel(
  containerChannelLabel: string | undefined,
  myChannel: string,
): boolean {
  return myChannel === "v5" ? containerChannelLabel === "v5" : containerChannelLabel !== "v5";
}
