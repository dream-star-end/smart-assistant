# Selfhost 列车优先的测试准入（P5）

`npm test` 在第一组测试前检查列车状态；`test:gateway`、web-react workspace 的
`test`（含根目录 `test:web-react`）和已有 commercial wrappers 都经 `test-mutex.sh`。
测试命令、断言、发布门列表保持原样。新增回归由 selfhost-gates CI 执行。

权威信号是个人版 `/var/lib/openclaude-v5-selfhost/lease.db` 和
`/run/openclaude-v5-selfhost/deploy.lock`，沿用 `OC_V5_LEASE_DB` /
`OC_V5_SELFHOST_DEPLOY_LOCK` 路径配置。只读 SQLite，不调用会初始化库的 `oc-lease status`。
开放列车（除 committed/failed 外，包括 planned 和 recovery_required）、granted lease、
被排他持有的 deploy.lock 都拒绝新测试，退出 75，提示先运行
`wait-for-trains.sh --self <会话名>`，收到 FREE 后重试。registered ride 只是排队意图，
本身不阻止测试。缺省路径确实不存在的普通开发机/CI 仍可测试；显式配置路径缺失、
数据库损坏/不可读或 schema 不匹配均拒绝（退出 2），`CI=true` 不会绕过检查。

正常准入只在“状态检查 → 尝试获取测试锁”期间持 deploy.lock 的短暂共享锁，
防止 worker/人工发车同时打开新列车。等待测试锁时每秒重查准入，最多仍为 1800 秒；
不持 deploy 共享锁等待，不用一个长时间休眠的 npm test 进程继续挡住列车 admission。
已获准的测试不打断，原有进程组清理、执行看门狗、退出码透传保持；列车等待旧测试自然结束。
因此本改动减少新测试插队造成的 admission 超时，并不保证已有测试或其它负载永不超时。

列车自己的 callback proof 也使用 `commercial-proof` mutex。放行必须同时证明：唯一
开放列车处于 building/cutover、数据库 executor_pid 位于调用者实际 `/proc` 父进程链、
执行器 fd 8 指向官方 deploy.lock 的同一 device/inode，且内核 fdinfo 记录该 fd 的
`FLOCK ADVISORY WRITE`。这也支持 worker 传下来的锁描述符。既不获取/解锁执行器的 fd，
也不信任 train-id、owner 或 HELD 环境标志；proof 仍须获取原 family mutex 并受看门狗保护。

`test-mutex.sh <family> '<command>' [args...]` 将参数原样作为 command 的 `$@`，例如
web-react 的 `vitest run "$@"` 保留文件和 filter 参数。`OC_TEST_MUTEX_LOCK_DIR` 仅用于
隔离 fixture 的测试锁目录，缺省仍是 `/var/lock`，不会绕过列车检查。

本批只提交个人版 draft PR，不发版、不登记 ride、不改商业树。须等当前 tip 列车 live 后，
由管家按 **P2 → P5 → P1** 安排合入。旧 worktree 的旧 wrapper 不会自动获得新规则，
需要后续同步已审提交；商业树工具另行 PR。

## R5a · 宿主研发任务也在同一边界让行

自用机上的 `oc-host-cmd-gate` 先按原规则分类。查询、交付状态、登记与协议通道仍直接通过。
从宿主入口发起的 medium、heavy（包括直接 tsc、治理命令和定向测试）分别排队。
按取得池内准入锁并登记票据的顺序放行，非按会话名或 PID 排序。两池保持独立，原
PSI、内存、swap、活跃槽和在飞任务的保护不变。等待票据只持自身 flock；进程退出后
下一位可清理无人持锁的票据，不用猜测任务寿命。在线任务不抢占，候选名额不跨等待保留。

选到候选槽后先无锁读取账本，忙时直接让行，不与正式切流抢锁。仅在复核时短持共享 deploy.lock，并在同一个 SQLite 语句里
检查开放的 selfhost train 和 granted lease。这样拆分准备释放 deploy.lock 也不能让新编译插队。
已在核验前获准的进程允许跑完；此机制不追溯改变已启动的 SSH 命令、直连宿主进程或独立
systemd 服务。列车自身的构建及测试仍走原执行器和原测试所有权证明，不给客户端增加豁免位。
在宿主 gate 上缺失或不可信的账本、锁不能按空闲处理。普通开发机的 test-mutex 语义不变。

排队不会启动待执行命令，也不写入发布账本。超出原等待预算返回 75，原因包括
`fifo`、`train_active`、`drive_granted`、`deploy_lock` 或 `release_unknown`。
这是未入场，不是测试失败。先检查列车和宿主状态；状态未知时核实锁和数据库，不删除锁或放宽门限。
宿主上长期阻塞的 recovery_required 必须走恢复流程。仅有 registered 申请不占用资源。

按建班至终态的半开时间窗核对 journal。只用 `reservation_v1=installed` 统计已安装入口，
单列 `alternate`（包括使用隔离账本的测试）和无标记历史样本。标记用于区分观测来源，不是
授权凭证。没有日志或没有正式请求时不能判定预约已生效；还要核安装摘要及真实等待和出队事件。

**交付边界。** 代码合入与宿主启用分开验收。确认版本包含该变更、健康、授权和无并发升级，
先用 `scripts/selfhost-setup-host-access.sh --refresh-gate <当前已安装文件的SHA256> --dry-run`，
再用同一摘要和 `--apply` 原子更新已存在的 gate，只更新二进制，不写密钥、wrapper 或 sshd。
安装后比对真实摘要和只读分类；异常用已验证的前版源文件及当前摘要按相同入口恢复。
不要将会维护 authorized_keys 的 `--gate-only` 当成单文件升级。
