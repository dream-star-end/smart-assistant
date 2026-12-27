# 生成文件冷热分层（OCV5-1665）

与旧版 tar 备份、Tape 和旧 CLI 分开。新链只处理本地 Docker 卷的 generated/，不扫 uploads、workspace、会话、密钥、数据库、源码或隐藏目录。不修改旧 tar 备份的 12 GiB 暂存线；那条链需要单独恢复。已复制到云端不等于允许删除本地。

## 两个实例的入口

- 入口：在已发布的不可变版本根执行 `node --import tsx packages/commercial/scripts/generated-cold-tier.ts --probe`。默认只读文件系统水位和压力，不打开 DB，不枚举卷。读数 eligible 只说明主机资源门，不代表已配置或已回收。
- `--plan` 需要所属实例受控环境、有效登记、私有状态目录和只读查询权限，按当前游标预览一页（只输出计数，不传内容、不移动游标）。只允许 v5。按实测的 host_uuid、hostname 和 current_database() 绑定实例，禁止复用另一实例的配置。
- `--scheduled` 需要专用外层互斥和受控身份。单次一个登记的用户，顺序最多 384 个目录条目、4 个文件；动态压力退让，90 s 后不再开新件。每次重新校验停机文件及资源门，遇异常立即终止。没有自动重试风暴，不用环境变量声明绕过授权。
- 个人机：仅 v3-dev-sg + openclaude_v5_selfhost。复用已批准的个人 Drive 服务身份，以独立前缀存储密文；不复用商业存储或 Tape。服务模板 scripts/host/oc-v5-generated-cold.{service,timer}，在部署核验、授权和非破坏演练满足后按机器配置变更流程安装。每次启动前尝试共享发布锁；仅在空窗启动，运行中继续按资源门让行。不会在商业机执行。不要改动任何在用凭据。
- 商业机：使用已批准的 COMMERCIAL_FILE_COLD_R2_* 独立文件网关，endpoint、bucket、prefix 逐一与登记文件对齐。只允许 TLS 或本机回环，直接回读目标，禁止拿本机兜底冒充验证。先按正式商业版发布流程交付读取端及工作脚本（含对应 ops/ocv5-308/model-release-operator）。另行经商业维护批准、正式 production mutation lease 及既有受控执行器注入当次 nonce 后才可运行；脚本复核双证明、主库身份与稳定槽。生产不得复制个人机 timer，不自动申请租约，不对线上用户做实验。不能证明实际可用就保持关闭。

## 启用前检查

1. 先确认历史文件读取端已经全量升级，包括当前主槽、待切版本、旧链接和可回退版本。隔离演练授权用户的下载、原链接、Range、媒体、Office 预览，验证跨 UID 拒绝、远端坏包保留原件、恢复后摘要与内容一致。当前入口支持 Master 代理的 404 回源，不是 FUSE；任意 shell、工作区脚本、裸路径及其他绕过代理的消费者不能假定会回源，须始终保留本地副本。未经验证不开始 release。
2. 每实例由受控密钥管理独立提供 /etc/openclaude/generated-cold.v1.key（32 个原始随机字节，root 独占、单链接），独立加密托管可恢复副本并做异机解密演练。不得提交、打印、通过聊天传递、临时生成代替丢失的密钥或跨实例复用。OCV1 旧引用存在时禁止替换或删除旧密钥。认证加密绑定 UID、规范路径、明文摘要；远端只以密文 SHA-256 定位。只有远端回读、解密、比对长度和摘要都成功才登记。
3. 经批准创建 /var/lib/openclaude-generated-cold（root 0700，与热卷同文件系统），禁止清扫 pending-*。登记 /etc/openclaude/generated-cold.json（root 0600，单链接）。未登记默认不做任何文件操作。以下只是字段示意，不能直接启用：

   ```json
   {"profile":"selfhost","hostname":"v3-dev-sg","hostUuid":"<本机受信主机 UUID>","database":"openclaude_v5_selfhost","endpoint":"drive:personal","bucket":"gdrive","prefix":"OpenClaude-Selfhost-Cold/v1/generated-ocv1","mode":"copy","users":[],"expiresMs":0,"restoreDrill":false}
   ```

   商业实例改用 commercial 及自身已核实的主机、数据库、专属存储字段，禁止填凭据。users 是获授权 UID 正整数白名单，默认不从数据库发现所有用户。expiresMs 是毫秒时间戳。远端的机房/租户许可、保留、密钥托管和删除同步必须通过审查；仅有外部网盘空间不代表可以存租户资料。
4. 先仅 copy。只读低峰扫描使用磁盘 ≥75%、可用内存 ≥2 GiB、CPU/IO/内存 PSI some avg10 分别低于 30/3/1，任一未知拒绝。限 64 KiB–64 MiB 单链普通媒体、PDF 和 Office 等文档；mtime 和 atime 均至少 30 天前。当前活跃容器、未结束任务、宿主归属不明、非活动账号、旧存储行和最近 30 天回热对象均避让。只凭 atime 不判断引用。旧的归档包、Drive 清单或 mtime 都不能作为移除依据。
5. 完成独立回源验证、核对无直接路径引用、明确允许释放的版本，才可受控改为 release 并设置 restoreDrill=true。每个 proofs 元素须含 uid、relPath、sha256（明文）、restoredRef（ocv1: 加密文 SHA-256）、access=proxy-only、expiresMs（最多 24h 内）。不含文件内容。获准复制的其他文件仍只复制，不获得移除授权。必须是已复制至少 24h 的同一版本，重读远端并复验，持用户生命周期锁复核，才将热文件原子移入私有暂存。事务确认后再次校验暂存原件才能退休。注意用户生命周期锁冲突时跳过，不能抢占。
6. 监测日志只取聚合计数。verified 是写入确认数；releasedBytes 为已移除文件逻辑长度，实际净回收按 df 和再回热量计算，不将上传量或单测用量算作回收。触发非预期上载、用户读延迟、回源失败、坏包或部署异常时停写。

## 停止和恢复

- 受控设置 /etc/openclaude/generated-cold.disabled 或停用定时器阻断新分层。停止写入不能关闭读取或删除索引、凭据与密钥。不能回退到不能识别 ocv1: 的版本；确需回退先在维护窗口恢复全部已归档件并校验，无 archived 引用后再退。
- 任意 pending-* 未清即暂停。有 original 时按私有 receipt.json 对账真实摘要、UID、路径、DB 状态；路径变化、目标已存在、冲突、缺文件或无法判定事务结果一律保留并人工复核。恢复必须在原用户互斥、目录归属验证和不覆盖写入下执行，校验后才清暂存。严禁整目录清理。只有回执没有原件时，也须核对本地和云端状态，不能跳过。
- 加密上传中断可能产生未引用密文，不能按年龄直接删。后续单独按全引用、回滚保留及云端到期策略治理。
