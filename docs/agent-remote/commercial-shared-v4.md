# 商业版共享远端节点（V4，默认关闭）

仅复用自用版正在提供服务的物理节点和订阅额度。不共用数据库、主控凭据、用户数据、授权、会话目录或计费记录。两个实例共用上游并发和额度；商业版初始每个 profile 设为 3 个并发组，包含一致性验证所需的并行度。若上游限流，先停商业接入，不把普通用户的本地请求自动导向远端。

## 前置条件

- 商业版按正式队列发布含此改动的 master、egress 与用户 runtime；检查 A/B、数据库、模型权威签发和新容器读回。所有生产写入走正式发布或 mutation lease，不能用旧包预挂真实供给。部署前评估与上个生产版本之间的全部差异。
- 首次灰度仅放行运维管理员：通过系统设置配置 `remote_pool_v4_enabled={"enabled":true,"allowedUids":["1"]}`，保留 `remote_pool_execution_enabled`。主控在启动时装配 V4；若晚于启动设定，须在下一个正式发布窗口重新装配。不要把商业 master 指向个人外部 relay，也不要开启个人版引擎、旧 CC/Codex 或跨池回退开关。
- 在商业主机独立生成受限执行身份，与个人版完全不同。节点的受管同步清单在原 primary 配置之外添加 `additionalMasters: [{publicKey,sourceIps}]`，只用商用执行公钥及商用实际出口 IP，双向核对独立来源限制和控制器指纹。沿用原管理方同步，不从商业版运行安装器替换节点。私钥不跨主机，部署端 `/etc/openclaude/remote-pool-keys/<key_id>-exec/` 下使用独立的 `v4_codex_id_ed25519`、`v4_antigravity_id_ed25519` 文件及固定的 `known_hosts`；key_id 为 `oc-rpool-prod-<name>`。先用受限执行身份分别预检，核实旧身份仍正常。执行密钥不用于节点管理。
- 新容器挂载需要签名权威和本地 Docker，首次授权后等待现有容器空闲自然轮换。不要强制回收在途容器。预挂载不是授权；每次调度重新核对已激活账户、模型安全版本、角色/精确授权、拒绝项和套餐。

## 首次接入

1. 在个人宿主受控目录中（目录 0700，文件 0600）导出清单。不要打印原始清单或提交到版本库。以下命令在已核对的源码树根执行。先核对节点实际主机指纹，不以清单本身充当第二路证明。
   ```bash
   umask 077
   runuser -u postgres -- psql -XqAt -d openclaude_v5_selfhost -f scripts/v5-commercial-remote-export.sql > "$manifest"
   scripts/with-production-mutation-lease.sh bash scripts/v5-commercial-remote-stage.sh "$manifest" "$host_fp" "$key_id"
   ```
2. 审核预演输出：仅同引擎、商业版本地已启用且有正价的型号，不替停用型号开价。确认后在同一包装命令末尾加 `--apply` 单次预置。只接受空池；会输出新 profile ID。模型仍为 staged、价格禁用、可见性 admin，没有普通用户授权；不得复制个人库执行指纹、通过标志或历史绑定。若断连，先查库再决定，禁止盲重试。
3. 以已登录且仍为 active 的商业运维管理员（UID 1）走授权 API；使用 `scripts/v5-remote-driver-commission.ts` 的 `policy-set` 传入明确的 `--max-credits-per-run`、`--max-credits-per-day`、`--max-paid-turns-per-run`、`--auto-verify-enabled false`，以及每个引擎各一个已预置、账户可用的 `--allowed-model`（例如 `codex:gpt-6-luna-remote` 和 `antigravity:antigravity-gemini-4-carbon-remote`）。只通过安全的 `--token-file` 和已核实的 `--url` 使用短期会话；不在输出、历史、源码中记录凭据。验证消耗上游额度及运维账户积分，未获预算不要启动。
4. 逐个 `cutover --driver <driver> --profile-id <uuid> --wait`，每个都要回读 `profile-status`：通过、目标指纹吻合、执行就绪、探针覆盖、正数 eligibleOfferCounts 和计费回执。同一型号以现有商业价格触发器激活，不给业务角色新增目录写权限。未通过不启用，不能以本地回退代替验收。
5. 先做管理员正控，再按授权范围放开灰度上限。空的 allowedUids 列表只表示无额外灰度限制，**不会授予任何模型**。管理后台「模型 → 特殊模型白名单」按商业版用户和带 `-remote` 的具体模型逐项授权/撤销；本地型号授权不能继承。检查普通用户目录和锁定区均不出现、直调/别名/委派/预热拒绝，已授权用户仅能用被授型号，撤销后同一连接下一轮也拒绝。实测绑定须为 V4、命中目标 profile；核对按实际用户结算，且个人版既有服务未变。

## 停止与回退

先关闭商业版 `remote_pool_v4_enabled`，核对各进程收到相同配置、停止新调度，待在途请求完成；核查账务和停止证明，保留审计和待核记录。需要停用型号时通过商业目录管理接口逐个停用；需撤销商用节点身份时只移除对应 additionalMasters 项并经受管同步复验，确认个人入口不变。版本回退前先关商用供给；旧版本不具备新的鉴权边界。禁止删除原节点、重登订阅、清除运行中绑定或给业务角色直接授予目录写权限。
