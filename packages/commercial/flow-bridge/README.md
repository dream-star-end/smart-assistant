# Google Flow Bridge Worker

这是**受信任执行机**上的出站进程，不是租户容器里的 `oc-flow`。Worker 持有 Google 登录 profile 和平台签发的 bridge token；租户只调用容器内置 CLI，不能选择 profile、项目或外部 URL。

## 安装与启动（不产生生成费用）

- Linux 5.3+、Python 3.9+，worker 自身只用标准库，无需 pip。另行配置受批准的 gflow CLI、浏览器、专用服务账号和登录 profile。不要使用带个人云盘/邮箱访问权的日常浏览器。上游适配按 gflow-cli 0.117.0 的参数和 JSON 输出编写；升级前重跑回归及获授权的端到端验收。
- Master 需先部署相匹配的 Flow 网关、迁移和开关。管理员运行 `scripts/flow-bridge-token.sh issue --label flow-worker-01`，安全传递生成的 0600 文件；一个 Worker 使用一个 credential，不共享 token。不要把 token 放命令行、日志或仓库。
- Worker 默认找 `/home/agent/.openclaude/bin/oc-flow`（**上游 wrapper**），不存在才从 PATH 找 `gflow`；不要指向平台租户 CLI。建议明确指定经过验证的绝对路径。

```sh
python3 flow_bridge.py set-token        # 隐藏输入；也可经受保护的 stdin 导入
python3 flow_bridge.py check --server https://master.example.org --flow-cli /opt/gflow/bin/gflow
python3 flow_bridge.py start --profiles default,acct2 --flow-cli /opt/gflow/bin/gflow
python3 flow_bridge.py status
python3 flow_bridge.py stop
# 前台/服务管理器模式：用 run 取代 start
```

`--state-dir DIR` 可用于每条命令（默认 `~/.flow-bridge`，目录须为 0700）。server 地址保存供后续启动，其他启动参数每次传入。`check` 只检查本地配置及可执行文件；不会 hello 顶掉活跃会话，不验证 Google 登录或上游额度。`status` 只说明本地进程状态；平台是否在线应查租户 `oc-flow status` 或 master 监控。后台日志在 `bridge.log`，请配置轮转。轮换凭证：签发新 token、停止旧进程、set-token、启动、确认注册后 revoke 旧 token；撤销缓存窗口约 30 秒。

## 一笔任务怎样完成

1. `POST /api/flow-bridge/v1/hello` 通报 profile 列表与单槽并发；`POST /poll` 长轮询，空闲返回 204。所有请求带 Bearer，hello 后带 `X-Flow-Bridge-Session`，作业请求另带 `X-Job-Nonce`。旧会话被顶替或鉴权拒绝时停止，不进行登录风暴。
2. 必须先成功 heartbeat 确认当前分配才调用上游。后台线程在取源、生成、上传时持续心跳；`cancel:true`、停止或超时终止本地生成进程组，先 TERM 再 KILL。不能保证撤回已被上游接受的生成。源图按本地文件字节偏移续传，检查 Content-Range、总长、SHA-256、文件类型。
3. 每笔新任务轮换到一个已配置的 profile，同一任务恢复时绝不换号。调用 `image t2i/i2i` 或 `video t2v/i2v/r2v`，每次一份；视频传 duration 和 max-credits，图片命令没有这两个参数。使用 job 专属临时输出目录、独立项目名。不要以轮换账号规避限流、封禁或地区限制。
4. **视频退出码 6 ≠ 再生成一次**。仅按结构化错误里的 `completed_media_ids` 在同一 profile 调用免费的 `data download`。按返回 ID 校验并只读本任务目录中的文件。失败、无 ID、丢 ACK 或 Worker 重启均不重放付费命令。人工对账时按任务号/专属项目查上游目录；平台 fetch 已完成产物不会再次生成。
5. HTTPS PUT 编号分块（每块 ≤4 MiB），带 `X-Chunk-Sha256`；最后 POST result 含 nonce、文件 idx/mime/bytes/chunks/SHA-256、媒体 ID 和 `flow_credits`。视频从生成返回的 `quoted_credits` 取值；显式 0 保留，缺失为 JSON null，交由服务端按准入估算结算，**不会把免费下载算作免费视频**。结果提交响应不明时先查服务端任务/账本，不自动重提生成。master 是文件校验与收费的唯一权威。

## 验证

从仓库根运行，不需凭证、不连接 Google：

```sh
python3 -B -m unittest discover -s packages/commercial/flow-bridge/tests -v
```

上游真实登录、账户权益、特定模型/时长是否支持应另行审批和抽验。本测试不代替 PG 四池结算或商业发布验收，详见 [上线审批方案](../../../docs/ocv5-1206-flow-media-rollout.md)。

### 个人版：工坊与生成共用专用浏览器

仅自用 V5 的本地系统服务在 master 为 `http://127.0.0.1:18790` 时可显式配置
`OC_FLOW_STUDIO_BROWSER=1`。须先发布同版 master、容器网关、桥目录（含
`studio_browser.js` 和 `studio_runner.py`），确认没有执行中任务后重载该桥；
worker 以 `1.2-flow-pool` 注册。非本地桥保持默认配置。个人版主账号需要该能力，
未就绪时拒绝派发，不得降低要求回到另一浏览器。未启用服务池时其他用户和商业版仍使用原 CLI。

仅首次授权或 Google 要求验证时由管理员在「生成画面 → Flow 连接」中完成并交还控制。
普通创作不需要先打开窗口。准备阶段使用 oc-browser 的原子 open-if-idle 复用活跃标签，
空闲回收后自动以同一专用浏览器重新打开最近的项目，仅保存项目 ID，不复制浏览器资料。
首次进入已授权的空工作区自动新建项目，不选择任意最近作品。提交与收取阶段禁止重启或重放生成。
不要在生成时交替操作标签页。出现上传授权须由本人操作。仅在收到 SENT 后，原页面、提交标记与唯一
新增作品均可确认时自动收片。渲染中继续等待；遇菜单、传输或浏览器驱动瞬时错误，最多再尝试收片
两次，不延长原任务期限。只能选免费原始尺寸，不选 GIF 或付费放大。下载失败的临时文件不交付。
提交结果未知、作品不唯一、归属变化或恢复次数耗尽，均停下核对作品和点数，不重发、换号或补记账。
桥日志 `studio_collect` / `studio_post_submit` 只记录作业号、固定阶段和重试计数，不记录页面或异常原文。

离线验证：仓库根目录执行 `python3 -m unittest discover -s packages/commercial/flow-bridge/tests`
与 `node --test packages/commercial/flow-bridge/tests/*.test.mjs`。

### 后台 → 服务池 → Google Flow

个人版所有者可接入 4 个独立服务账号窗口，只可使用获准提供此服务的账号。
在专用窗口本人登录，进入 Flow 项目并交还控制，点「验证并启用」。只验证编辑器或
新建项目控件，不发起生成。上游可能保留任务数据，管理员可在服务账号中看到工作记录。
普通用户只调用原有工坊/导演/oc-flow，不能选择账号或取得登录态。尊重现有实例
白名单（未配置时全员）、额度和使用者账单。不需要向用户发放额外令牌。

接入首个账号后统一走服务池，状态与最近验证时间保存到实例 Flow 状态目录；
轮询选择空闲账号，每单新建隔离项目，不复用私人项目，不回传项目 ID。
并发数仍受实际 worker 与站点上限限制。暂停不打断已在途的单。最后一个账号暂停、
失效或需要复核时停止新接单，不回退到私人账号。请核查异常订单后再手动恢复。

#### 共享服务池上游留存（仅个人版）

- 仅从新任务的受信回执建立清理清单，不扫描、认领历史记录。图片/视频的项目指纹由浏览器桥随结果返回；不同版本交接时缺少指纹只交付不清理。升级须一并发布 `project_seal.js`，并确认个人版桥在空闲时重载。旧桥不能补录。
- 图片、视频在本地文件校验和结算完成后登记；配乐只登记已下载、作品入库且任务事务已提交的 Producer 独立侧聊。24 小时后在服务账号空闲时复查本地文件摘要。**删除上游项目将同时永久删除其中的提示词、素材及成品**；侧聊仅在唯一歌曲且同时删除歌曲的开关明确未选中时删除，曲库和本地成品不删。不要在服务账号的任务项目中追加人工素材。
- 72 小时规则只接受已确认还未提交、无输入、可确认空白的预检失败项目。超时、提交结果未知、缺回执的旧任务不自动清理。改动、对话追加、身份变化、页面或确认框不匹配均停止。涉及接管或繁忙先让行；点击后若结果不明绝不重试。
- 主服务专用目录 `OC_FLOW_STATE_ROOT/pool-retention-v1`：pending 到期复核、claimed 已认领（异常中断需人工查验）、review 待查、done 只留空标记。不要把已认领条目改回 pending。后台仅显示按槽位汇总，不暴露会话、项目标识或路径。暂停服务账号停止该槽新清理；回滚时保留目录和交付文件。
