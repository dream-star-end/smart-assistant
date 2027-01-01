import { isModelDegraded } from "../lib/cursorModelPicker";
import type { PublicModel } from "../lib/types";

/**
 * 模型是否被后端标注为降级(0108 provider 健康度)。判定权威在 cursorModelPicker
 * (picker 排序与此共用)，抽离至无 UI 依赖纯模块以打破 ModelSelector <-> ModelSelectorPanel 文件环。
 */
export function isDegraded(m: PublicModel): boolean {
  return isModelDegraded(m);
}

export { modelLabel } from "../lib/cursorModelPicker";

export type LockedSelectInfo = {
  label: string;
  minPlanCode: string;
  minPlanName?: string;
  modelId: string;
};
