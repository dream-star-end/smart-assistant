# 商业版生成物：GCS 接入与验收（OCV5-1665）

范围：[生成物分层](generated-cold-tier.md)的独立商业后端，使用 GCS JSON API，不挂载文件系统。默认关闭。
支持三阶段受控推进：`gcsStage="canary"`（64 KiB 合成探针）、`gcsStage="copy"`（指定白名单租户只拷贝不删本地）、`gcsStage="release"`（仅对已满 24h 观察且具备同版本 `oc-archive-v1` 逐件回源证明的 `backed_up` 对象执行只读校验退热）。不改变 R2、Tape、个人 Drive 或个人 GCS 的目标、密钥与读权限。不动数据库、会话、上传原件或工作区。

## 准入

1. 先由商业运维核实商业项目归属、允许区域和数据跨境/租户许可，单独批准 IAM、预算与维护窗口。需要商业专属私有桶，名称为 `oc-commercial-` 开头、后跟 2–49 个小写字母/数字/连字符且首末为字母或数字。统一桶级访问、禁止公开访问，审计读取及写入；记录实际桶区域、存储级别、软删除/版本保留、日志和流量计费。禁止自动按年龄删除此命名空间。不得沿用个人项目、个人登录、个人 GCS 挂载、备份账户或同桶换前缀。
2. 商业运营方给写、读身份分别授予仅限该桶 `commercial/generated/ocv1/` 下对象的 `storage.objects.create`、`storage.objects.get`；不授列举、覆盖、删除或设置 ACL 权限。独立保管恢复用密钥；原始密钥与签发凭据不得进入环境变量、代码、聊天或租户容器。先验证凭据自动轮换及告警。没有商用短票签发者时停止，不能以导出个人私钥代替。
3. 通过官方商业发布链交付读取端、归档脚本和平台的 Agent 取回入口（OCV5-1677），验证主槽、候选和回退版本。不是个人版搭车即商用上线。商用 GCS 非敏感启动配置仅 `COMMERCIAL_FILE_COLD_GCS_BUCKET`，Master 与受控执行器指向同一登记桶。旧 R2 保留给旧引用，不能让旧工具代传 GCS 对象。只在主机上使用原有 root 私有的 OCV1 密钥及其恢复副本。
4. 由商用身份签发器在主机私有 tmpfs `/run/openclaude-generated-gcs`（root 0700）原子换入 `reader.json` 与 `writer.json`（root 0600，普通单链文件，非软链）。字段为 `role`（reader 或 writer）、`hostname`（实际主机名）、`bucket`、`expiresMs`（毫秒，剩余 >60 秒且 ≤1 小时）、`accessToken`（相应短票）；每请求重读。短票的实际授权边界由 GCP IAM 强制，不能靠文件中的声明。签发服务、IAM 和凭据分发不在本代码中。写票仅在批准的复制窗口提供。关闭写入不能撤销在用读票和读密钥。

### 写入前与轮换时

每次上传前先在本机检查两张票。写票须剩余超过 60 秒，读票须剩余超过 120 秒（上传和按代读取各 60 秒），且两者不能是同一令牌。缺票、角色/桶/主机不匹配或时限不足时不发上传请求。两串不同令牌并不能证明身份分离，仍须在签发器和 IAM 独立核实。

按代读取时重读最新读票，不复用预检值。单独读取只需剩余超过 60 秒的读票，不要求保留写票。预检不能保证云端授权，也不能阻止上传后撤权或票据轮换失败；此时按下文停止、对账，不自动重传。

## 首次验证：禁止用生产用户试跑

- 所有操作均须走生产官方执行器、生产变更租约和已有权限校验，不在容器里执行生产命令。先核当前版本、数据库身份、稳定槽、读端注册、时间同步、私有状态目录和停止开关。默认 `--probe` 仅读资源门，不验证云端或权限。
- 经批准在受控主机登记 `/etc/openclaude/generated-cold.json`。以下是不可运行的失效示例（还需填写真实主机、UUID、数据库、专用桶，填入不超过一小时的过期时间）：

```json
{"profile":"commercial","hostname":"<host>","hostUuid":"<uuid>","database":"<db>","endpoint":"https://storage.googleapis.com","bucket":"<commercial-bucket>","prefix":"commercial/generated/ocv1","mode":"copy","gcsStage":"canary","users":[],"expiresMs":0,"restoreDrill":false}
```

- 受控执行 `packages/commercial/scripts/generated-cold-tier.ts --gcs-canary` 一次。走相同的停机、压力、维护租约与稳定槽检查；不查用户卷，不推进游标。仅产生 64 KiB 合成内容，OCV1 加密后发一次仅创建 POST、收到对象代后再以独立读身份发一次按代 GET。先核对 `synthetic=true`、`verifiedBytes=65536`、`releasedBytes=0` 和目标代回执；无此回执（含压力退让但返回 0）不算成功。按商业运维规则私存合成对象版本用于清点，程序无删除权限。只验证传输和解密，不是 Agent、实际租户或可退热证明。
- 云上 412、超时、响应丢失、损坏、越权、失去续签或超出预算时停止。分层工作进程不自动重试、不跟随重定向、不用最新版本或本机缓存兜底。写入成功但未获确认的对象可能成为孤儿；核对存储审计、数据库引用和回退保留情况，不重放未知结果或按年龄清空。
- 通过探针后，**另行审批**单一测试 UID、流量上限、时段和次数；登记改为 `gcsStage:"copy"`、`users:[获准测试UID]`，无 proofs。依次执行原入口 `--plan` 和一次 `--scheduled`（不得自动排程）。每批最多 4 件、每件不超过 64 MiB，原件不动；只选过去 30 天未读且未修改、非活动且无使用中的受保护引用的候选。先核实挂载访问时间可信；扫描无法替代业务引用核对。不将任何已登记对象跨后端改写。远端名只含固定前缀和密文散列；引用为 `ocv1:gcs:<bucket>:<generation>:<ciphertext-sha256>`。保留原有 `ocv1:<sha>` 和普通 CAS 路径。
- 在隔离环境使用同版本、同 UID 和原路径，独立索引设为 archived，初始本地必须不存在。验证实际 `oc-archive recall` 后的可读性和内容摘要、第二次本地读取、网页与预览、跨租户拒绝、旧代读取和故障保留。不得为演练更改源库状态，不能拿 backed_up 或本地命中充当云端证明。

## 阶段 3 退热（`gcsStage="release"`）与前置边界

仅在完成首窗探针、阶段 2 隔离回源与跨机灾备实证、主服务 `COMMERCIAL_FILE_COLD_GCS_BUCKET` 接线及常驻读票轮换就绪后，方可按单批短窗启用 `gcsStage:"release"`：

- 必须同时满足 `mode:"release"`、`restoreDrill:true`、`users` 非空、有效期 ≤1 小时、且 `proofs` 内每条记录均附同桶 `ocv1:gcs:<bucket>:<generation>:<sha256>` 的 `oc-archive-v1` 回源证明（`checkedMs <= now` 且 24 小时内有效）。缺 `gcsStage:"release"` 或无逐件证明时默认拒绝（`promoteBackup` 无同桶授权时返回 `false`）。
- 退热阶段仅以只读模式初始化 GCS 端（`commercialGeneratedGcs(bucket, 'read')`），**不需要写票与写 IAM**；未入账或无对应 proof 的文件直接跳过，游标独立存于 `cursor-gcs-release.json`，不与拷贝游标互相遮蔽。
- 退热前仍逐件执行本地双时间 ≥30 天、账本 `backed_up` 满 24 小时观察、回热后 30 天冷却、在线按代读回解密校验、租户生命周期锁与 `pending-*` 暂存核验。
- 商业放量前另须保持写急停开关（不撤读票）、监控告警与预算核查；删账号时 `cold_volume_files` 级联删除实现密码学不可恢复，物理孤儿对象清理需另定生命周期或独立 GC 策略。旧 CLI 禁止并发处理相同范围。不可把上传字节数当作磁盘净回收。

Google 文档：[创建](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/insert) · [读取](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/get) · [前置条件](https://docs.cloud.google.com/storage/docs/request-preconditions) · [定价](https://cloud.google.com/storage/pricing)。
