/** PostgreSQL adapter and compatibility exports. The verifier itself has no DB dependency. */
import { findActiveByHostAndBoundIp } from "../compute-pool/queries.js";
import type { ContainerIdentityRepo } from "../crypto/containerVerifier.js";

export {
  ContainerIdentityError,
  compareHash,
  hashSecret,
  makeContainerRequestVerifier,
  parseContainerToken,
  verifyContainerIdentity,
  type ContainerIdentity,
  type ContainerIdentityContext,
  type ContainerIdentityRepo,
} from "../crypto/containerVerifier.js";

/**
 * 默认 repo。底层调 compute-pool/queries 的模块级 getPool() singleton。
 *
 * 不接受 Pool 入参 —— 即使传进来我们也用不上,签名诚实一点,避免 caller 误以为
 * 可以注入测试 pool。测试路径请直接用 memRepo(见 containerIdentity.test.ts)。
 */
export function createPgIdentityRepo(): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid: string, boundIp: string) {
      const r = await findActiveByHostAndBoundIp(hostUuid, boundIp);
      if (!r) return null;
      return {
        id: r.id,
        user_id: r.user_id,
        bound_ip: r.bound_ip,
        host_uuid: r.host_uuid,
        secret_hash: r.secret_hash,
      };
    },
  };
}
