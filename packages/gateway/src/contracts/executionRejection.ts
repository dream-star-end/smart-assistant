/** 快照不可用 → 本地路径**拒新 turn**(调用方不得 catch 后放行)。 */
export class ModelCatalogUnavailableError extends Error {
  /** 结构化错误码(与 LocalExecutionRejected 同一张码表,便于调用方统一映射)。 */
  readonly code = 'MODEL_CATALOG_UNAVAILABLE' as const
  constructor(readonly reason: string) {
    super(`model catalog unavailable: ${reason}`)
    this.name = 'ModelCatalogUnavailableError'
  }
}

/**
 * 本地路径(无 envelope)的**结构化拒绝**码(方案 §3 真值表 / §6)。
 *
 *  - `DELEGATE_MODEL_UNKNOWN`:caller 显式指定了当前投影里不可路由的型号,不得 inherit。
 *  - `DELEGATE_MODEL_FAMILY_NOT_ALLOWED`:委派显式指定了非四大家族（Grok / Gemini / GPT / DeepSeek）的型号,在起进程前 fail-loud 拒绝（OCV5-897）。
 *  - `DELEGATE_CODEX_UNSUPPORTED`:codex delegate / provider pin 的本地 turn。现状是
 *    晚期被 CODEX_BILLING_GUARD(submit 时)拒 —— 那时 runner 已 spawn、容器已起进程;
 *    本批**产品化提前到创建 runner 之前**,给出稳定错误码而不是一句 guard 文案。
 *  - `MODEL_NOT_AVAILABLE`:模型不在本 uid 的投影里(未 active / 未授权 / 未知),
 *    或合成路径找不到可路由的非 codex 兜底。码与 master §6 统一(不回显 model/provider)。
 *  - `MODEL_CATALOG_UNAVAILABLE`:投影拉不到(见 ModelCatalogUnavailableError)。
 */
export type LocalExecutionRejectCode =
  | 'DELEGATE_CODEX_UNSUPPORTED'
  | 'DELEGATE_MODEL_UNKNOWN'
  | 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED'
  | 'MODEL_NOT_AVAILABLE'
  | 'MODEL_CATALOG_UNAVAILABLE'

/** 本地路径判定拒绝(**在创建 runner 之前**抛)。调用方按 code 映射用户面错误。 */
export class LocalExecutionRejected extends Error {
  constructor(
    readonly code: LocalExecutionRejectCode,
    message: string,
  ) {
    super(message)
    this.name = 'LocalExecutionRejected'
  }
}

/** 统一取结构化码(两类拒绝共用一张码表;非本体系错误 → undefined)。 */
export function localExecutionRejectCode(err: unknown): LocalExecutionRejectCode | undefined {
  if (err instanceof LocalExecutionRejected) return err.code
  if (err instanceof ModelCatalogUnavailableError) return err.code
  return undefined
}
