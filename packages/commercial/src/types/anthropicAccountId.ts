/**
 * canonical UUID(8-4-4-4-12 hex,任意版本)校验。
 *
 * 故意不强制 v4:Anthropic profile.account.uuid 可能用 v1/v5,运行时校验
 * 仅防御明显脏数据(空串/非 UUID 字符串)进入 metadata 重写。回填脚本和
 * applyUpstreamAuth 共用同一正则,语义统一。
 */
export function isUuidLike(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}
