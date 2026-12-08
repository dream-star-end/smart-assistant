import { isModelDegraded } from "../lib/cursorModelPicker";
import type { PublicModel } from "../lib/types";

/**
 * 模型是否被后端标注为降级(0108 provider 健康度)。判定权威在 cursorModelPicker
 * (picker 排序与此共用)，抽离至无 UI 依赖纯模块以打破 ModelSelector <-> ModelSelectorPanel 文件环。
 */
export function isDegraded(m: PublicModel): boolean {
  return isModelDegraded(m);
}

/**
 * 模型展示名。后端 PublicModel.display_name 是权威标签（pricing.ts），但前端类型
 * 宽松透传（`{ id: string; [k]: unknown }`），故运行时做一次 string narrowing，
 * 缺失/非串时退回 model id —— 绝不臆造映射，避免与后端两套权威源漂移。
 */
export function modelLabel(m: PublicModel): string {
  const dn = (m as { display_name?: unknown }).display_name;
  return typeof dn === "string" && dn.trim() ? dn : m.id;
}

export type LockedSelectInfo = {
  label: string;
  minPlanCode: string;
  minPlanName?: string;
  modelId: string;
};
