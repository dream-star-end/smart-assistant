# Selfhost 列车优先的测试准入（P5）

`npm test` 在第一组测试前检查列车状态；`test:gateway`、web-react workspace 的
`test`（含根目录 `test:web-react`）和已有 commercial wrappers 都经 `test-mutex.sh`。
单主干的 `v5-ops` 第一片通过 `v5HostAdmission.test.ts` 调用显式大项目预约回归，
校验低内存拒绝、小包对照、堆上限和并发配对。子进程失败、用例缺失或跳过都不能通过。
已退役的 `selfhost-gates` 不再提供覆盖；这条用例不代表整套准入测试已执行。
修改预约、交接或调度逻辑时，另在 Linux 运行
`python3 -I -B scripts/__tests__/testMutexTrainPriority.test.py -v`，核对完整结果。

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

## R5b · 分段让行与跨池预算

每次进入宿主的 medium/heavy 仍在自己的 FIFO 中等待。两边队首选槽时短暂共享
`joint.admission`，清点另一池的物理锁和仍有存活证据的脱离任务；等待者、已退出任务不计。
只在同一临界区内检查和认领，不带着准入锁运行命令或等发布。原池内上限、内存底线、
PSI、swap 和发布预约均继续独立生效。**不调整宿主 cgroup，不抢占已运行任务。**

按默认 Node 堆上限的 2:1 比例，heavy 计 2、medium 计 1；这不是按 GiB 承诺内存。
常态总上限 7（3 重仍可再进 1 中，不能同时放满 3 重 2 中）；原压力降到 2 槽的档位
上限 4，降到 1 槽时上限 2，暂停档不放行。总额不足时记录 `joint_budget`，超时 75。
缩池后高位槽上的存活任务继续计入本池和联合预算，但高位槽不能再分配。
准入日志 `joint=申请后总权重/当次上限`；同一作业可能先后因预算和发布排队，按
`job_id` 去重。两个池内各自 FIFO，不承诺跨池全局顺序或无限期等候。

内联 shell 函数通过命令位置的 `"$@"` 等转发不明程序时，保守按 heavy 入场，不能
通过声明 light 降级。`git status "$@"` 等只用位置参数传参的命令仍按原规则分类。
这不等于静态识别任意脚本内隐式启动的任务；无法从命令行识别时应显式升档。

多段验证在**容器内**使用下列入口。每一段经过独立 SSH 和原强制门，前一段返回后才提交
下一段；段间不占宿主物理槽，遇发布重新排队。失败立即停止并保留退出码（含 75），不重跑
任何已完成段。每段必须独立给出自己的目录、环境；不传 stdin，不用于交互或后台驻留。

```sh
host --stages "cd $WT && ./node_modules/.bin/tsc -b" \
  "cd $WT && npm run check:governance:fast"
```

对 stdin 为 /dev/null 的普通单字符串调用也支持窄范围自动拆分，例如
`host "cd $WT && npm run check:governance:fast && npx tsc -b" </dev/null`。
仅识别可选的绝对路径 cd 和两个以上简单校验命令，以字面量 ` && ` 分隔。环境前缀、
引号、变量、管道、重定向、复杂 shell、带输入或 detach 的普通调用仍完整执行。
不对已入场的任意脚本内部、单个长进程或其他宿主服务做切割。分段不是事务，
工作树变动会被下一段看到；只用于独立工作树中可分别执行的检查。

合入后先核对来源与旧摘要，再按 R5a 方法独立刷新 gate。由容器内当前 wrapper 的属主
运行 `bash scripts/selfhost-setup-host-access.sh --refresh-wrapper <旧摘要> --dry-run`，
核对后使用相同旧摘要和 `--apply`。只原子替换现有客户端，不写凭据、sshd 或宿主门。
两处分别核对 SHA 和实测；回退也用可信的前一版渲染源及当前摘要。

## 个人宿主大型 TypeScript 编译（OCV5-1632）

同一台个人宿主的 `npm run typecheck`（包括 run-script、workspace 和本机回落）、
Web 构建（包括 `npm run bundle` / `npm run-script bundle`）、`tsc -b` / `--build` 与受管编译种子默认共用一个大编译名额；仅下述 OCV5-1660 的可核实组合有第二席。按命令位置解析，
复合命令保留首个重任务标签，同时累计大编译标记；不依赖 HEAD、冷启动或有无增量文件。
标记只收紧准入，**不授予更大的堆**。受管树的直接入口
`cd <树> && node_modules/.bin/tsc -b [单个项目] [--verbose]` 单独判定：

- 本地启动器可带 `./`，构建参数仅限 `-b` 或 `--build`。项目仅认根方案中的一个
  `packages/…`（可带 `./` 前缀、尾斜杠或 `/tsconfig.json`），实际配置必须在本树且非软链。
- 不指定项目、显式 `packages/commercial` 和引用它的 `packages/cli` 使用原 4608 MiB
  预算，其他已知项目沿用原始堆。显式项目由原 CLI 直接编译，不触发根预热。
  仍沿用根同族冷锁；即便 protocol 已有声明，项目自身没有构建信息也计冷。
- 所有字面形式共用一次解析，堆和配对使用同一结果。多个项目、未知路径、额外参数、
  复合命令不自动提额或配对；不重写调用者命令或显式堆上限。

显式单项目检查（OCV5-1242）：在已识别的 tsc 命令中，`-p` 或 `--project` 后
单独指定 `packages/commercial` 或 `packages/cli`（含路径前缀、尾斜杠或
`/tsconfig.json`）也预约大编译名额。只增加预算记账，不自动提堆、不新增配对资格；
其他包、同名前缀和非项目参数不因此占用名额。例如
`tsc -p packages/commercial/tsconfig.json --incremental --pretty false` 仍沿用原堆。

宿主明确限制在 2048 MiB 以内的直接 CLI 仍属普通重任务；npm 脚本能自己重新指定
堆大小，不适用这一例外。无法透视任意自定义脚本内部的编译或一个进程自行启动的并发。

单份大编译复用原先权重 3、两池总额最多 5、可用内存至少 6144 MiB 的约束，更严的水位、
发布优先和 cgroup 限额不变。占用证据包括脱离任务和旧版仍在运行的已知编译标签。
等待同类编译时释放计算槽与普通重任务队首；内存、联合或准备预算不足也不占队首。
其他任务仍须独立满足所有门槛，并不保证有压力时一定有空位。

**OCV5-1657**：大编译另持一张 `compiler.queue.*` 顺序票。大编译排队者不必反复抢普通队首：
等待上一个大编译时只保留顺序，轮到自己再进普通准入；普通重任务和短测试仍可独立竞争剩余预算。
在 `heavy.admission` 选择器繁忙时，仅对有真实槽锁和大编译元数据的任务确认交接。
若普通队首因资源压力没能发布让行提示，只有大编译队首在选择器外只读复核实际在途列车或已授租约。
仅用于在原上限内核算等待时间，不写票、不取得发布锁；未知状态不补时，也绝不据此启动命令。
顺序票不代表已经入场；取消或异常退出后内核释放票锁，下一位回收失效票，再核算全部资源和发布条件。
不保留 SSH 请求之外的命令副本；连接中断、超时、已启动命令返回非零都不自动重放。

仅默认等待策略下，确认存在在飞大编译、冷编译同族互斥、锁定的前序编译票（`compiler_fifo`），
或内存合格且联合预算在 4 / 5 档被在飞任务占用时，排队交接可与发布让行
**共用**原有累计 20 分钟上限；不增加默认 180 秒普通等待或 23 分钟绝对上限。
显式等待期限不获得编译补时，单纯压力、无元数据占位和普通 FIFO 也不获得编译补时。
按 `tsc_reservation`、`compiler_ms`、`release_ms` 和 `joint` 分辨实际占用与等待；
准入门明确报告超时 75 才代表未启动。仅刷新 R5a 的宿主 gate，不替换客户端或凭据。
手动维护不得锁住准入选择器等待；直接内联打开这些锁的常见写法会被拒绝
（`manual_admission_lock`），使用[清理交接协议](selfhost-disk-gc-admission.md)。

## 动态第二个编译名额（OCV5-1660）

只在**一份大编译在跑、没有任何其他计算任务**时，队首可尝试与它并行。
两者各占一个真实 heavy 槽。只为这次选择允许权重 3+3，占满后不再接第三个任务。
资源不足自动退回单编，压力严重时按原规则停收。只决定新请求能否启动，不驱逐在跑命令。

- 仅限 UID 3 的不同受管 `wt-*` 工作树，核实真实路径、设备号与 inode。
  必须是单条 `cd <绝对路径> && <编译命令>`；支持直接根 tsc 构建、受管 npx tsc 构建、
  根 typecheck 及明确的 Web workspace typecheck、build、bundle。根脚本
  `npm run bundle:web-react` 和 `npm run-script bundle:web-react` 也按 Web bundle
  记账；刷新前已启动且误记为零的旧槽仍占大编译名额，不用于配对。复合命令、未知脚本、
  自定义堆、旧版元数据、脱离任务、无 systemd、相同冷编译族不配对。
- 不下调堆。按原命令预算 3072 / 4096 / 4608 MiB，另各留 512 MiB 非堆空间。
  在跑任务按其预算与真实 scope 峰值取大者；两份预算加其余组内占用（至少 256 MiB）
  不得超过 `memory.max`；当前组内存加新任务预算不得超过 `memory.high`。
  现行 9 GiB 上限可以容纳满足条件的 4.5+3 或 3+3 GiB 组合，不能开两份 4.5 GiB。
  不能为并发而换命令、伪报堆、改 cgroup 或绕开受管入口。
- 首任务须已启动至少 2 秒，进程起始时间、scope 成员和用量可核实。可用内存至少
  7680 MiB，扣除预计额外用量后还须有 1536 MiB。宿主交换区使用率低于 75%，
  有新鲜且不活跃的换页样本；组内交换量低于 256 MiB。组 CPU 配额至少 4 核，
  宿主及组内 CPU some、内存 full、IO full 的 PSI avg10 分别低于 30%、1%、3%。
- 任何证据不完整就不开放第二席。两池短选择器中复核资源、发布、预热、冷启动和较早
  的其他池请求。推测性预热与 Docker 全盘盘点让行真实编译票，不删除失效票。
- 按 R5a 校验摘要并刷新宿主 gate。只按正式日志 `reservation_v1=installed` +
  `action=admit compiler_pair=1`（字段可不相邻）统计，核对 `joint=6/6`、`heap_mb`
  和两份独立作业的退出码。测试夹具数据不能算作实机吞吐。若有异常从可信前版源
  按同一摘要保护入口回退；宿主管理环境 `OC_HOST_COMPILER_PAIR=0` 亦可关闭新配对。

## 长编译结束时的发布交接（OCV5-1633）

宿主门刷新时，前一版可能已为正在运行的 bundle 写出 `root_tsc_budget=0`。
只有确认占用的槽才读取兼容标签；已知 bundle 仍按大编译计，不能据旧版零值放行第二份。

发布预约超过 15 分钟后，只有同一序号、仍有效的 `heavy-drain-v1` 尾段，
确实发生重任务退出、只剩一个非批量 medium 且此时压力检查不通过，才补一次心跳。
第三行 `residual-spent-v1` 记录这次交接已用，连续失败不再续；过期或换序号不复活。
35 分钟绝对上限、90 秒开发让行和发布时的重新检查不变。这个提示不授予发布锁。

判断能否让一个普通 medium 使用预约期的剩余位置时，区分宿主**压力档**与编译**预算**。
只在原来是正常 7 档，实际是一份大编译加首个普通 medium（4/5），可用内存、换页、
内存和 IO 压力证据均完整且合格时保留这个位置。预算已收紧为 5，绝不按 7 放行。
额外准备费、第二个 medium、嵌套批次、真实在途列车与锁冲突仍按原规则拒绝。
