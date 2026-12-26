/** Non-secret compute pool defaults. Capture only at the caller's original read boundary. */
export function readNodeBootstrapSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    /** 本地 node-agent 二进制(build 产物)。bootstrap 前 caller 确保存在。 */
    localBin: env.OPENCLAUDE_NODE_AGENT_BIN ??
      "/opt/openclaude/openclaude-v3/packages/commercial/node-agent/node-agent",

    /**
     * 远端 node-agent 回连 master baselineServer 用的 base URL(HTTPS,含端口)。
     * 空 → baseline 同步禁用(自 host 或纯开发场景)。
     * 实际部署时由运维把 master 的 18792 经 Caddy 反代到此 URL。
     */
    baselineUrl: env.OPENCLAUDE_MASTER_BASELINE_BASE_URL ?? "",

    /**
     * 远端 node-agent L7 anthropic 反代回连 master 的 mTLS URL。
     * 配齐才会启用 D.1c 反代(同时写 internal_proxy_bind:<gw>:18791 + master_mtls_url
     * 到 yaml,node-agent 启动后在 18791 监听 plain HTTP,反代 mTLS 到这里)。
     * 空 → 不写这两行,node-agent 不启 internalproxy 模块(self-only / dev 兼容)。
     * 实际部署时形如 "https://34.146.172.239:18443"。
     */
    mtlsUrl: env.OPENCLAUDE_MASTER_MTLS_URL ?? "",

    /**
     * 同 VPC 内 worker 回连 master 的 mTLS URL(私网 IP 形式)。
     * 配齐才启用智能选择;空 → 所有 host 都走 MASTER_MTLS_URL(向后兼容)。
     * GCE / AWS / Azure 等云不允许同 VPC 实例通过外网 IP 互通,VPC 内 worker
     * 必须走 master 的内网 IP。判断依据 = compute_hosts.host 是否 RFC1918 私网。
     * 实际部署形如 "https://10.146.0.2:18443"。
     */
    internalMtlsUrl: env.OPENCLAUDE_MASTER_MTLS_URL_INTERNAL ?? "",
  };
}

export function runtimeImageTag(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_RUNTIME_IMAGE?.trim() ?? "";
}

export function imageDistributionConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.OC_IMAGE_DISTRIBUTE_CONCURRENCY ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : 2;
}

export function shouldForceStaleImageRecycle(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_V5_FORCE_STALE_IMAGE_RECYCLE === "1";
}

export function shouldStartHostCounterGc(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== "test";
}
