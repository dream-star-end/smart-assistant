/**
 * 上游 `/v1/messages` 的凭据 header。
 *
 * **parity 契约**:验签/fence 端的同名常量在 commercial `http/proxy/modelAuthorityGate.ts`。
 * 两侧各持一份是有意的(gateway 不允许 import commercial —— 容器不该看见计费/DB 代码);
 * 漂移由 commercial 侧 `__tests__/modelAuthorityGate.test.ts` 的跨包断言守护。
 */
export const AUTHORITY_HEADER = 'x-oc-model-authority'
export const TURN_LEASE_HEADER = 'x-oc-turn-lease'
export const LOCAL_CATALOG_HEADER = 'x-oc-local-catalog'
