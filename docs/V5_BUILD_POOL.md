# 个人版：隔离编译预检池（OCV5-1466）

## 容器内定向单测（不占宿主命令槽）

在个人版共享工作树根，指定 1–8 个短小、无需数据库、浏览器或宿主设施的 Node 单测文件：
`scripts/v5-local-test.sh packages/protocol/src/__tests__/collaboration.test.ts`。
蜂群成员可直接验证各自改动，不要把多路单测与 `tsc -b`、构建拼成一个宿主命令。

此入口使用容器 Node 22.15+ 和 tsx；通过包的 exports 解析本树工作区，只借用与
package-lock.json 一致的运行时三方依赖，不改共享 node_modules，不联网安装。
若运行时缺包级依赖，可用持久卷 `.v5-unit-lane/<锁文件 SHA256>/` 下已按同一锁核对的私有副本
（保留包级路径，根 node_modules 链到容器运行时）。不会把缺少的嵌套版本替换为根版本。
锁不匹配、依赖缺失或需要特定宿主环境时，按原路径单独运行宿主测试。
跨会话一次一批，单文件串行，低优先级、768 MiB 老生代上限；等槽 20 秒或低内存未启动返回 75，
整批 90 秒超时返回 124，测试失败直接返回，不自动重跑。仅供开发反馈，不替代正式门禁。

## 入口与边界

在个人版 admin 容器的共享卷独立工作树根目录，**不需要产物的开发预检优先走此入口**。
同一任务不要再并行启动一份原始命令。先审阅并暂存需要验证的变更；命令不替你暂存。
日常使用（按需选一条，非整组运行）：

    python3 -I -B scripts/v5-build-pool.py --status
    python3 -I -B scripts/v5-build-pool.py typecheck
    python3 -I -B scripts/v5-build-pool.py --remote-only root-ts

    python3 -I -B scripts/v5-build-pool.py protocol
    python3 -I -B scripts/v5-build-pool.py client-core
    python3 -I -B scripts/v5-build-pool.py channels
    python3 -I -B scripts/v5-build-pool.py web-ts
    python3 -I -B scripts/v5-build-pool.py --local kernel

typecheck 是个人端串行组合 root-ts + web-ts，绑定同一份输入；任一失败即停止，输入漂移作废。
未取得可信快照时直接在本机走原 npm run typecheck，不上传、不共享。独立前端检查只选 web-ts。
--status 只看个人机 socket、商业发布队列阻挡和最近 24h 最多 1000 行代理日志中的决策计数；
空计数不证明从未使用。clear-local-only 不代表远端已批准。代理日志中 route=guest 且 rc=0
才是客机成功，预检最终退出为 0 也可能只是本机成功。拒绝阶段可在个人机
journalctl -u oc-v5-pool-broker.service 中看 pool_dispatch_v1 的 stage/reason，禁止采集源码、密钥或会话。
商业发布排队、发布在途或监控不明时不绕过停单保护。客户端等待覆盖冷依赖构建、同步和执行，
不延长客机租期。布局、浏览器、preview 类型检查、指定文件的单测、要落盘的构建不属于此池。

实际客机 profile 只有 root-ts（根 tsc -b）、web-ts（前端类型检查）、web-build（含类型检查的前端构建）、
gateway（容器网关打包）、protocol / kernel / client-core / channels（各自完整包单测）。不接受任务脚本、任意参数、路径、
远程地址、令牌或数据集。**只预检，不保证在请求树留下构建产物**。需要 dist、声明文件或正式证据仍用原命令；
合并、签名、数据库、切流和验收不采信开发预检。个人版发车可独立请求同树 web-ts；
不是直接使用先前的预检结果。受管工作树的部分编译入口也会自动分流；有落盘要求的步骤仍在本机完成。

### 发车和异常恢复

- 宿主在取得编译槽前已尝试外派时，回落命令继承本次调用的防重入标记。
  本机仍执行完整检查，不在持有编译槽时二次外派。需单独刷新宿主 gate，合并不代表已安装。

- 前端未命中缓存且同树 CI 证据不足时，发车只外派 web-ts，Vite 留本机。发请求前最多用
  2 秒只读个人 broker 近一小时最后 128 行；最近连续 3 次 RUN 无有效回码（不把空闲槽、
  准入失败或主动停单算作 RUN）时直接本地验证。日志读取超时或出错也改走本地。
  若 staging 已有非空普通文件 tsconfig.tsbuildinfo，优先增量编译。仅当最近一次 web-ts RUN
  成功且不超过 80 秒时才尝试外派（5 分钟目标扣除近期约 220 秒非 Web 耗时）。其他 profile
  的成功不能抵消 web-ts 的失败或慢响应。没有增量文件的冷编保留原分流；显式 force 只跳过
  速度偏好，不跳过故障、资源或验证门。历史耗时和文件存在都不能替代本次 tsc。
  不延长或缩短运行中的任务期限。只有匹配此次输入的客机成功回码能免本机类型检查；
  客机真实非零（包括 75）仍阻止发布，不能当成基础设施故障。开发任务继续按下述策略试探恢复。
- 共享站点数据库节点出现慢 PG 后，保持实时探测，120 秒内不接新任务，新的慢样本重新计时。
  已运行的作业仍按原条件即时撤销，不等待宽限期，不改 PG、PSI、资源和商业发布保护。
  池持续不可用时，按同一时间窗对照个人 broker 的 pool_route_v1、pool_dispatch_v1 和节点上的
  pool_run_v1、pool_revoke_v1；STATUS 能响应不代表客机能运行。
- 自动刷新把制镜脚本和客机入口纳入失效判断。核对打包后的客机根文件系统内工具及父目录权限，
  即使种子提交相同，节点根镜像摘要不同也算未收敛。刷新只非阻塞预留单节点，上传后重查准入，
  远端换入前同时核对 ingress-run / ingress-deps 两锁、VM 单元不活跃且 jobs 为空；忙时保留旧镜像，
  记为跳过而非已更新。安装或回退仍按后文空闲维护流程，先验证一台的低权工具和真实客机回码，
  再处理下一台；不因构建或 STATUS 成功宣称已恢复。

- 未暂存改动、未跟踪输入、依赖/版本无法辨认时会直接本机验证；不会替用户暂存修改。
  想共享时先自行审阅并仅暂存预期文件。git write-tree 只读取当前索引生成树对象，不创建提交。
- 仅相同 base、索引树、锁文件、Node/npm/TS、profile 和模式的**重叠**请求合用一次执行；
  结束之后重新请求必跑。私有目录内至多 256 个 flock 桶；碰撞会排队但不共用结果。
  先在容器内汇合，再向宿主请求计算槽。所有本机执行均以正常明文命令走 host 资源门。
- 缺槽经有限排队后仍忙、未配置、拒绝、传输中断或 VM 被抢占时改走个人机；已收到的非零退出码（包括 75）
  直接失败；应答畸形、任务错配、版本漂移不得视为通过。个人机也无容量时遵循原排队/退避语义。
- 多树冷编译另外自动保留近来确实命中过的 TS 快照；仍做完整探针重放与真实 tsc，
  缓存时间只参与淘汰选择。此优化不依赖预检入口。
- 个人版受管 Linux 工作树首次运行根 `./node_modules/.bin/tsc -b`（可加 `--verbose`），
  无已有声明目录时优先匹配两代精确快照。若只改动已纳入解算的至多 32 个普通
  `src/*.ts(x)` 源文件（含子目录，不含声明），可由 TypeScript 逐项目增量复查并传播类型变化。
  日志 `rechecked root delta` 表示完成复查，不是跳过编译。新增、删除、配置、依赖或
  解析探针变化不走该复用路径。直接 restore 仍要求精确匹配；诊断失败不安装、不发布。
  排障时用 `OC_V5_WORKTREE_AUTO_ROOT=0` 禁用预热；CI 和显式项目参数原样交给 tsc。
- 个人宿主安装新版准入脚本后，受管 symlink 工作树的本机 `root-ts`（含无槽回落及
  `--local root-ts`）仍发出原始 `cd <树> && node_modules/.bin/tsc -b`，不加 shell 前缀。
  未显式指定堆时，受管根编译给预热子进程和真实 CLI 同设 4608 MiB 老生代上限。
  直接构建 `packages/commercial` 或引用它的 `packages/cli` 也按此预算，不运行根预热。
  [宿主准入规则](ops/selfhost-test-train-priority.md)列出支持的单项目、命令形式与冷锁规则。
  不是预分配内存，也不改变客机、CI 或 cgroup 限额。宿主 `MemAvailable`
  至少 6144 MiB，原门槛更高则从高；同一时刻最多一份自动提额任务，跨分支也生效。
  按 1536 MiB 一个权重计，自动提额任务记 3 而不是普通重任务的 2；有此任务时
  两池总权重通常不超过 5；仅在[动态第二席条件](ops/selfhost-test-train-priority.md)全部满足时，
  允许与另一棵树的较小编译占满 6。两份 4608 MiB 不配对；压力要求更低时从低。
  仍执行同头冷编译互斥；内存不足或已有自动提额任务时让出队首，不持计算槽等待。
  准入超时返回 75（未启动）。仅更新代码而未刷新宿主门禁副本不会改变堆预算。

## 隔离端安装与生产优先约束

本 PR **不安装服务、不改宿主访问权限、不发生产命令**。没有隔离端时，默认就是个人版。
不要用生产 SSH、Docker socket、真实数据库、共享目录或应用凭据替代独立虚拟机。
以下是开通验收契约，并非本 PR 已部署的基础设施：

1. 个人机管理员管理的单次转发通道 /run/oc-v5-pool/guest.sock（父目录和 socket 均 root 持有，
   禁组/其他写，peer uid 0）。仅接收一行 JSON（≤2048 字节），内容为版本 v=1、nonce、
   profile、snapshot（tree/base/lock/node/npm/ts），无源码包、环境变量和命令。经批准的独立代理
   负责对接客体专用串行或 vsock 通道，不能让客体访问宿主 API。未准入/抢占返回 UNAVAILABLE 换行。
   成功完成原样回传字段另加数字 rc。只转发有效终态，断连销毁客体；失败不得改写成功。
2. 独立生产监控而非个人版决定是否许可。发布意向（含候选预热、排队和回退）、告警、延迟不明或恶化、
   隔离不全、急停任一条件存在即撤销许可。每秒重新探测并原子签发私有 /run/oc-v5-pool/permit.json：
   boot（宿主 boot_id）、sample_ms（CLOCK_BOOTTIME 毫秒）、job（32 位小写 hex）、
   healthy/latency_ok/isolated/enabled=true、deploy_pending=false。许可不得跨任务重用或盲目续签。
3. 独立挂载 /var/lib/oc-v5-pool，不与系统盘或业务盘共用 I/O 预算。生产根盘、/var、计算盘均须
   低于 85% 且生产磁盘告警解除。系统可用内存准入 ≥20 GiB，运行保底 ≥12 GiB，CPU/内存/I/O 的
   PSI some avg10 分别低于 10/1/3%。核实 KVM 能力、隔离磁盘和空载回收，不拿商业用户做压测。
4. 生产受信目录单独安装并校验 scripts/lib/v5_pool_guard.py。只允许固定 oc-v5-pool.service
   （system.slice；Type=notify、WatchdogSec=5、RuntimeMaxSec=930、KillMode=control-group、
   TimeoutStopSec=3、SendSIGKILL=yes、Restart=no、NoNewPrivileges=yes）。整个组最多单任务、
   4 vCPU 当量、CPUWeight≤10、MemoryMax=8 GiB（含 VMM）、MemorySwapMax=0、TasksMax≤256、
   独立设备读写各≤32 MiB/s、各≤500 IOPS。守护器每秒复核许可、生产锁与压力；不持有生产锁。
5. 经审批的固定低权前台启动器 /usr/local/libexec/oc-v5-pool-vm-once 只运行一次性无网卡 VM，
   不得脱离 cgroup；禁共享目录、转发、宿主服务和任何生产凭据。独立受信的离线镜像供应流程
   必须预置精确源码/索引与按锁安装的依赖到客体 /work/source；不满足时拒绝，不从生产拉取代码。
   客体仅执行 /usr/local/libexec/v5_pool_peer.py serve（python3 -I -B，非 root）。
   客体 /run/oc-v5-pool/guest.json：v、profile、snapshot、job、boot（客体 boot_id），
   guest.claim 为 root:执行主组、0660 的空文件。一次领取后销毁。任务超时 780s，整机最多 900s。
6. 先隔离环境实测，再按单独生产审批和维护互斥机制开通。验收包含网络禁达、限额、过载、
   监控断更、发布意向、执行中撤销、断链、已失败不重跑、销毁与个人机回退。未验收禁止开通或扩容。
   回退：先撤销许可并确认专用组清空，再下线专用通道；个人机 --local 无需远端。

## 运行时架构与组件清单（OCV5-1470）

完整隔离构建池采用“个人机代理 + 商业机双层零 sudo 入站 + 每秒真实探活许可守护 + 一次性无网 KVM 客体”四段式闭环；**任何组件未部署、探针异常、被抢占或断连一律返回 `UNAVAILABLE\n` 并透明回退到个人机本地执行**。

| 组件脚本 | 宿主机角色 | 安装目标 / 单元 | 职责与安全边界 |
|---|---|---|---|
| `scripts/v5-build-pool.py` | 个人机（容器+host） | 工作树内置 | 入口 CLI、256 桶同输入重叠单飞、`--relay` 单行元数据转发、失败/不可用回退 |
| `scripts/lib/v5_pool_broker.py` | 个人机（root） | `oc-v5-pool-broker.service` (`/run/oc-v5-pool/guest.sock`, `0600`) | 接收 `--relay` 请求、核验本机 `base`/`tree`/`package-lock.json` sha256 与发布队列空窗、按需构建/缓存并经专用受限 SSH 密钥同步 `deps-<lock>.sqfs`、打包最小 git packfile 发给 `RUN` 并严格核对回传 |
| `scripts/lib/v5_pool_ingress.py` | 商业机（双层零 sudo） | `oc-v5-pool-ingress.service` (`/run/oc-v5-pool/ingress.sock`, `0660 root:oc-pool-ingress`) + `/usr/local/libexec/oc-v5-pool-ingress-ssh` (`--ssh-client`) | 强制命令客户端忽略 `SSH_ORIGINAL_COMMAND` 仅透传 stdin/stdout；守护进程仅允许 `STATUS`/`SYNC_DEPS`/`RUN` 三条有界指令，构建只读 `job.ext4`、申领单作业许可、启停 `oc-v5-pool.service`、经 `peer.sock` 透传 1 行 JSON 并在 `finally` 释放许可、删临时目录与 `fstrim` |
| `scripts/lib/v5_pool_permit.py` | 商业机（root） | `oc-v5-pool-permit.service` (`/run/oc-v5-pool/permit-ctl.sock` `0600` + 原子写 `/run/oc-v5-pool/permit.json`) | 每秒真实探活（禁缓存绿灯）：PG `deploy_state`（`phase='stable'` 且 `candidate_slot` 空）、活跃槽 `/healthz` 与 egress `/internal/v5/egress-health` 200 且 ≤1000ms、`monitor-state.json` 新鲜（≤300s）且主机项零 `bad`（仅放行 `ci_base_red`/`gate_waivers`/`friction_pipeline` 非主机提示项）、`/proc/locks` 确认 `production-mutation.lock` 无持有者（禁 `flock`）、部署 marker 与 `development-release-queue.db` 无活跃项、`/` `/var` `/var/lib/oc-v5-pool` 全 <85%、`MemAvailable`（准入 ≥20G / 运行 ≥12G）与 PSI（cpu<10/mem<1/io<3）达标、无急停文件；任意探针转红立刻撤销许可 |
| `scripts/lib/v5_pool_guard.py` | 商业机（root） | `oc-v5-pool.service` (`Type=notify`, `WatchdogSec=5`) | 单作业监督器（内核 6.8.0-155 原生兼容 `/dev/loopN` `io.max`，零改动），每秒复核 `permit.json`、cgroup 限额、`/proc/locks` 与内存/PSI，违约 ≤1s SIGKILL 整组 |
| `scripts/lib/v5_pool_vm_once.py` | 商业机（`oc-pool-vm` + `kvm`） | `/usr/local/libexec/oc-v5-pool-vm-once` (`0755 root:root`) | 只读 `OC_POOL_JOB`（32 位 hex），校验只读镜像与 `peer.sock` 后直接 `os.execv` 前台启动无网 `qemu-system-x86_64 -enable-kvm -nic none`（`-machine q35,accel=kvm,usb=off,vmport=off -cpu host,-vmx,-pmu -smp 4 -m 6144 -no-reboot`） |
| `scripts/lib/v5_pool_image_builder.sh` | 镜像构建 | `all\|kernel\|initrd\|rootfs\|deps` | 构建 `guest-vmlinuz`（`0444` 复制自宿主内核）、`guest-initrd.img`、`guest-rootfs.sqfs`（含 `oc-pool-guest-init` 与原版 `v5_pool_peer.py`）和按 `package-lock.json` sha256 锁定的 `deps-<lock>.sqfs` |

## 部署清单（开通前须单独审批并走维护互斥）

1. **商业机独立卷与账户**：
   - 独立稀疏 ext4 镜像经 `losetup --direct-io=on` 挂载到 `/var/lib/oc-v5-pool`（`root:root 0755`），下建 `images/`、`deps/`、`jobs/`。
   - 创建无登录 shell 的专用低权账户 `oc-pool-vm`（加入 `kvm` 组）与 `oc-pool-ingress`（SSH `authorized_keys` 强制绑定 `command="/usr/local/libexec/oc-v5-pool-ingress-ssh",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty,restrict`）。
2. **商业机镜像与可执行件安装**：
   - `bash scripts/lib/v5_pool_image_builder.sh all --out /var/lib/oc-v5-pool/images` 生成 `guest-vmlinuz`、`guest-initrd.img`、`guest-rootfs.sqfs`（均为 `0444 root:root`）。
   - 安装 `/usr/local/libexec/v5_pool_guard.py`、`/usr/local/libexec/v5_pool_permit.py`、`/usr/local/libexec/v5_pool_ingress.py`、`/usr/local/libexec/oc-v5-pool-vm-once`（源自 `v5_pool_vm_once.py`）和 `/usr/local/libexec/oc-v5-pool-ingress-ssh`（`exec python3 -I -B /usr/local/libexec/v5_pool_ingress.py --ssh-client`），全部 `0755 root:root`。
3. **商业机 systemd 单元**：
   - `oc-v5-pool.service`：`Type=notify`、`WatchdogSec=5`、`RuntimeMaxSec=930`、`KillMode=control-group`、`TimeoutStopSec=3`、`SendSIGKILL=yes`、`Restart=no`、`SuccessExitStatus=75`、`NoNewPrivileges=yes`、`CPUQuota=400%`、`CPUWeight=10`、`MemoryMax=8G`、`MemorySwapMax=0`、`TasksMax≤256`、`IOReadBandwidthMax=/var/lib/oc-v5-pool 32M`、`IOWriteBandwidthMax=/var/lib/oc-v5-pool 32M`、`IOReadIOPSMax=/var/lib/oc-v5-pool 500`、`IOWriteIOPSMax=/var/lib/oc-v5-pool 500`（使用环回盘时另叠加 `/dev/vda` 同等 I/O 限流）。
   - `oc-v5-pool-permit.service`（root 常驻，写 `/run/oc-v5-pool/permit.json` 与 `/run/oc-v5-pool/permit-ctl.sock`）与 `oc-v5-pool-ingress.service`（root 常驻，监听 `/run/oc-v5-pool/ingress.sock` `0660 root:oc-pool-ingress`）。
4. **个人机代理**：
   - 在 `/etc/openclaude/oc-v5-pool-broker.env` 配置 `OC_POOL_REMOTE_HOST`、`OC_POOL_REMOTE_USER=oc-pool-ingress`、`OC_POOL_SSH_KEY`（专用无口令 ed25519 密钥 `0600`）与 `OC_POOL_KNOWN_HOSTS`（固定商业机 host key）。
   - 启动 `oc-v5-pool-broker.service`（root，监听 `/run/oc-v5-pool/guest.sock` `0600`）。

## 急停与回退命令

- **商业机 1 秒急停**（立刻撤销许可并在 ≤1 秒内杀停在跑 VM，零影响商业服务）：

      touch /etc/openclaude/oc-v5-pool.disabled
      systemctl stop oc-v5-pool.service

- **商业机恢复开通**：

      rm -f /etc/openclaude/oc-v5-pool.disabled

- **个人机侧急停 / 彻底回退本机执行**：

      touch /etc/openclaude/oc-v5-pool-broker.disabled
      # 或停代理服务（v5-build-pool.py 自动回退本机 host 准入）
      systemctl stop oc-v5-pool-broker.service
      # 单次强制本机执行（跳过远端代理）
      python3 -I -B scripts/v5-build-pool.py --local protocol

## 离线检查

    python3 -I -B scripts/lib/v5_pool_client_checks.py
    python3 -I -B scripts/lib/v5_pool_peer_checks.py
    python3 -I -B scripts/lib/v5_pool_guard_checks.py
    python3 -I -B scripts/lib/v5_pool_runtime_checks.py
    python3 -I -B scripts/lib/v5_pool_router_checks.py
    python3 -I -B scripts/lib/v5_pool_slots_checks.py
    python3 -I -B scripts/lib/v5_pool_health_checks.py
    python3 -I -B scripts/lib/v5_pool_cold_checks.py

上述用例已接入 `scripts/__tests__/v5WorktreeNew.test.ts`。它们验证协议、探针矩阵、入站/代理编排、镜像构建脚本与状态变化，不是生产机开通验收。

## 非商业共享宿主模式（`standalone` / `site_db_shared`，OCV5-1563）

商业机（`OC_POOL_HOST_MODE=commercial`，默认）全部行为与门槛保持零改动；当构建池部署在独立或共享非商业宿主机（如 `hk-bohe-01` / `site-db-hk-01`，16C / 15.6 GiB / 97G SSD）时，通过环境变量启用对应模式：

- **`OC_POOL_HOST_MODE=standalone`**：跳过商业机专有探针（`commercial-v5.env`、`deploy_state`、活跃槽与 egress HTTP、`monitor-state.json`、`production-mutation.lock`、`development-release-queue.db`），保留 `/dev/kvm`、`/var/lib/oc-v5-pool` 独立环回卷挂载隔离、急停文件 `/etc/openclaude/oc-v5-pool.disabled`、磁盘 `<85%`、PSI 与可配置内存门槛（默认准入 `7 GiB` / 运行 `2 GiB`）。
- **`OC_POOL_HOST_MODE=site_db_shared`**：在 `standalone` 基础上叠加 Site DB 实时护航探针：
  1. 本地 PostgreSQL `SELECT 1` 探活与延迟上限（`OC_POOL_PG_MAX_MS`，默认 `150` ms，超限立刻将 `latency_ok=false` 撤许可，≤1s 停 VM）；
  2. `openclaude-site-db-agent.service` 活跃检查；
  3. 备份避让（检测到 `oc-site-db-backup` / `pg_dump` 进程运行即暂停新作业准入）。
- **可配置资源边界（保留安全上限校验）**：
  - `v5_pool_guard.py`：`OC_POOL_HOST_MODE`、`OC_POOL_MEM_ADMIT_GIB` / `OC_POOL_MEM_RUN_GIB`、`OC_POOL_CPU_QUOTA_MAX_PCT`（默认 `400`，上限 `1600`，16C 宿主推荐 `800`）、`OC_POOL_IO_BPS_MAX`、`OC_POOL_IO_IOPS_MAX`、`OC_POOL_PSI_{CPU,MEM,IO}`；
  - `v5_pool_vm_once.py`：`OC_POOL_VM_VCPUS`（`1..8`，默认 `4`，16C 宿主推荐 `6`）、`OC_POOL_VM_MEMORY_MIB`（`2048..8192`，默认 `6144`）；
  - `v5_pool_broker.py` & `v5-build-pool.py`：`OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK=1`（个人机对接非商业构建宿主机时跳过商业发布队列门禁，`--status` 显示 `mode=standalone-remote`、`queue_check=skipped` 与 `available`，不输出任何密钥/IP）。
- **Site DB 共存隔离（`hk-bohe-01`）**：
  - `postgresql@16-main.service` 配置高优 systemd drop-in（`CPUWeight=500`、`IOWeight=500`、`MemoryLow=1G`、`MemoryHigh=3500M`、`MemoryMax=4G`、`OOMScoreAdjust=-500`）；
  - `oc-v5-pool.service` 处于最低调度权重（`CPUWeight=10`、`CPUQuota=800%`、`MemoryMax=8G`、`MemorySwapMax=0`、`TasksMax=256` + 环回卷与底层块设备 I/O 限流）。
- **共享宿主急停与回退**：
  - 宿主机 1 秒急停：`touch /etc/openclaude/oc-v5-pool.disabled && systemctl stop oc-v5-pool.service`（恢复：`rm -f /etc/openclaude/oc-v5-pool.disabled`）；
  - 个人机回退本机：`touch /etc/openclaude/oc-v5-pool-broker.disabled` 或 `systemctl stop oc-v5-pool-broker.service`，或恢复 `/etc/openclaude/oc-v5-pool-broker.env.kl-mirror.bak`。

## 分流、共享宿主冷启动与运行告警（OCV5-1625）

### 路由与授权

- 保留原主节点；只有已开通非商业池的管理员才能在个人机 broker 的受信环境文件另设
  `OC_POOL_EXTRA_REMOTES`（最多 3 个逗号分隔的额外 IP，主机在内必须使用互异的规范 IP），
  以及可选的混合商业节点 `OC_POOL_COMMERCIAL_HOST`（配套 `OC_POOL_COMMERCIAL_SSH_KEY`、
  `OC_POOL_COMMERCIAL_KNOWN_HOSTS`、`OC_POOL_COMMERCIAL_USER`，含额外节点合计最多 3 个从节点）。
  商业节点按节点独立执行 `release_queue_idle` 队列准入（探测前与打包后双检）并要求远端声明
  `host_mode=commercial`；商业发车排队时仅跳过商业节点，不影响非商业共享节点继续接单。
  只填已完成独立隔离、专用低权强制命令与固定主机指纹验收的节点。不从工作树或调度请求接收目标，
  不发现机器、不创建凭据、不默认回商业机。移除此项即恢复原单点。配置错误拒绝远端，而非悄悄选一台。
- 多节点并行 STATUS，只在同一轮比较获准的空闲节点。每台须声明 standalone/site_db_shared，
  只在旧单点兼容缺失的 host_mode。先按连续基础设施失败次数从少到多，再优先已有精确锁文件的依赖、
  响应耗时（100ms 一档）和最久未使用。多节点模式退避 15/120/600/900 秒（封顶 900 秒），
  仅经验证的客机回码重置失败计数，STATUS 成功不重置；状态只驻留于 broker 进程。
  非商业模式按端点分配在途槽位，商业模式保持全局独占。选定后不在不同节点重复发 RUN；不确定状态沿用本机预检回退，
  有效的非零结果原样返回。多节点模式记录 pool_route_v1 下标与粗分类，不打印地址。
- 更新顺序：在空闲区间持个人 broker-dispatch.lock 和目标 ingress-run/ingress-deps 锁，确认无 VM 和
  待办目录，保存旧版本。先装同版本 peer 客机镜像、permit 与 ingress，再更新个人机 broker。
  更新独立机镜像可从原只读根镜像解包到私有空目录，只替换固定的 v5_pool_peer.py 后重封并核对；
  不修改工作区、锁文件和已缓存依赖。仅重启池进程。回退按反序恢复旧副本，不动 PG 或站点。

### 非商业池预热

- 默认关闭。在受信的 oc-v5-pool-ingress.service drop-in 显式设 `Environment=OC_POOL_PREWARM=1`；
  仅 standalone/site_db_shared 生效。给该单元设 IOWeight=10，挂载卷和底层设备分别设
  IOReadBandwidthMax=32M、IOReadIOPSMax=500。不要放宽 VM 本身的带宽、IOPS、内存指标或 PSI 门槛。
- 受限接入层按固定路径、属主、类型、权限和总量（≤768 MiB）检查内核、initrd、根镜像、
  精确锁依赖及本次只读作业盘。已有页缓存直接复用；缺页分块预读，每秒最多 12 个 1 MiB 冷块，
  不锁内存。限时检查 Site DB 许可及 I/O 余量，仅剩 I/O 压力时先等，不健康即退。
  等待不占 VM 许可，预热完成仍走 acquire 复检和原有运行时守卫。pool_warm_v1 是预热记录，
  不是远端完成证据。pool_run_v1 只报阶段和分类。撤去专属 drop-in、空闲时重启接入层即关闭。
- 仅本地 Unix 套接字、无数据库 URL 的 site_db_shared 节点，允许在 permit 单元单独启用
  `Environment=OC_POOL_PG_REUSE_CLIENT=1`。只保留低权 psql 客户端进程，首次连接后每次用
  `\connect` **重新建立数据库连接**，再执行 SELECT 1。计时从发送重连命令前开始；
  连接、查询及完整读取仍受 150ms 门槛约束。慢、退出、额外输出、短读直接拒绝并丢弃进程，
  不在同一探测内重试、不缓存绿灯。pool_revoke_v1 在许可被撤销时只记录固定分类。
  撤掉该配置恢复逐次启动客户端；所有操作只在无在途作业、持维护互斥时切换池服务。
- 香港共享节点采用比上文初装规格更紧的隔离：oc-v5-pool.service.d/40-shared-1625.conf 设置
  `Environment=OC_POOL_VM_VCPUS=3`、`Environment=OC_POOL_CPU_QUOTA_MAX_PCT=400`、
  `CPUQuota=400%`、`AllowedCPUs=4-15`、`Nice=10`，使 VM 不占用 0–3 核。不改变任何其他服务的
  CPU 亲和性。此掩码仅适合该节点 0–15 的拓扑；原 6 vCPU 在重负载下触发过 PG 慢探测。
  回退仅撤销该单元专属配置并 daemon-reload，下一台一次性 VM 才使用旧规格。
- 个人宿主另用 `python3 -I -B scripts/lib/v5_pool_cold.py --dry-run` 检查已实测的冷存储额度。
  仅在 v3-dev-sg 有同值 6 GiB（OCV5-1626 接管后的额度）运行时保护时执行 --apply，随后 --verify；不重启，
  不改存储或服务参数。IOWeight=80 是相对优先级，不等于硬限速，效果依赖块设备调度器。
  --rollback 只移除本单自己的策略，要求原运行时额度仍在，防止误降至基础单元的 1 GiB。

### 测量与告警

- --status 中 available 只表示个人代理入口就绪；targets_configured 是配置数，非在线节点数。
  offload_history_24h_last_1000_lines 是截断窗口。完整窗口在个人宿主执行
  `python3 -I -B scripts/lib/v5_pool_health.py`（默认只读）。分流率 = 带有效返回码的 guest 次数 /
  有效调度决策；编译失败仍算远端执行，成功只看 rc=0；无样本显示 null。不计未请求远端的本地命令。
- 在个人版 live 含本版脚本且私有 watch 已连通后，将 scripts/host/oc-v5-pool-health.service
  和同名 .timer 装到 /etc/systemd/system/，daemon-reload 并 enable --now 该 timer。每两分钟查近
  24h，连续 3 次未能分流时排入原私有告警队列；计划停单不触发，6h 以内去重。仅后续真实客机
  应答才发恢复，不把时间窗口滑出当成恢复。告警仅队列回执不是投递证明。回退 disable --now 该 timer。

## 二期：分节点并发与宿主压力排队（OCV5-1630）

- **每个非商业端点一个正在执行的任务**，单主机没有变成多槽。最多 4 台受信端点；不同端点的
  RUN 可并行。每个请求最多选择并投递一个 RUN。重叠同输入在容器单飞层合并，不把串行旧结果当新结果。
  维护方继续对 /run/oc-v5-pool/broker-dispatch.lock 取独占锁；正常非商业请求持共享锁，
  与旧代理和运维的独占操作互斥。商业模式仍独占并检查生产发布队列，不开启新排队策略。
- 同一代理内按进入候选队列的顺序分配；进程间按规范端点标识而非数组下标互斥。只探测未占用节点，
  选定后立即释放未选中的临时锁。不持续询问忙机；外部 STATUS 若显式 busy，在预算内最多复核一次。
  许可拒绝、协议错误、连接失败不重试。重建依赖与打包共用一个本机准备槽；冷依赖同步另有单独互斥，
  防止传输时缓存被淘汰，已有依赖的节点无需等待其他节点上传。开始 RUN 前释放准备槽。
- 代理环境 OC_POOL_QUEUE_SEC 默认 8 秒，OC_POOL_PRESSURE_QUEUE_SEC 默认 60 秒，均为 0–90
  的整数，后者不得更小。该等待预算不会因切阶段而重置。可用内存不足 6144 MiB、交换区用量
  ≥85%、内存或 I/O 的 full avg10 分别 ≥1% / ≥3%，或本机遥测不可用时，选择较长预算。
  这并非整个预检时限。监听并发上限是配置节点数另加 4，超出直接拒绝。等待中不预占 VM 或
  本地重任务槽。仅关闭写端的客户端仍可接收结果，响应端消失、禁用、停机或等待超时不再晚发。
  未分流时仍受本机原资源门约束。仅需停用等待时将两项设为 0，持维护锁在无作业时刷新代理。
- pool_wait_v1 的 acquired 只表示拿到节点，不是执行成功。--status 的 queue_24h_last_1000_lines
  和完整监测的 queue 分别记录等待数、获槽数、压力等待数、最长等待及超时；取消不算连续基础设施
  失败，不产生恢复。只有 pool_dispatch_v1 的 guest 和退出码才可用于判定真实远端结果。
- 香港共享池保留单 VM、单许可。双实例内存预算及控制面隔离均未达标，禁止仅增加服务实例数。
  慢 PG 探测立即拒绝并隔离异常客户端，后续探测先非阻塞回收；未退出时仍拒绝，避免反复派生。
  在持个人 broker 独占维护锁、远端 ingress-run/deps 锁且作业目录为空时，备份并替换 permit，
  仅重启许可及接入服务，核实 fresh SELECT 1、PG 与站点进程不变。回退使用相同空闲窗和备份。
  不以普通容器或共享业务机的宿主 shell 替代缺少 KVM 的一次性隔离客机。

## 大型编译专项（OCV5-1636）

- 工作树需要根类型检查、又不希望在远端被拒后启动本机大编译时，执行
  `python3 -I -B scripts/v5-build-pool.py --remote-only root-ts`。
  同样支持 web-ts、web-build 和组合 typecheck。该选项不改默认路径，也不拦截原始 npm/tsc。
  无可信快照、未取得结果或输入变化不能算成功；未分流返回 75，不回退、不重投。
  要区分未分流与真实 guest rc=75，核对 client 的 guest 行与代理的 pool_dispatch_v1。
  与默认调用使用不同单飞键，避免把本机通过当作远端结果。仅开发预检，不给发布门提供凭据。
- 仅非商业代理的 root-ts/web-ts/web-build 给整个 SSH RUN 1280 秒预算：传输按 150 秒估计，
  另计制镜 60、预热 60、许可及启动 18、连接和等结果 45+870、清理 47 秒及余量。
  外层 relay 对这三个 profile 使用 2220 秒，覆盖排队、依赖准备及同步。没有延长客机命令 780 秒、
  VM 900 秒、授权 930 秒及任何健康探测期限；非零结果仍原样返回。小任务和商业代理 RUN 仍为 890 秒。
- --status 的 large_compiles_24h_last_1000_lines 与监测的 large_compiles 按大型任务分别列出
  有效调度数、真实客机响应、退出码 0 次数和占比（guest/decisions），另列准入拒绝与执行阶段未返回数。
  省略无样本类型。使用相同时间窗对照香港 pool_revoke_v1 与 pool_run_v1；不能从 run.unavailable
  直接推断编译错误、超时或已在本机重跑，也不能用一次单测的成功代表根编译成功。
- 香港本地策略（不是所有机器的默认值）：先核 CPU 拓扑与 VM 的 4–15 掩码。在预留区给
  oc-v5-pool-permit.service 配置 `AllowedCPUs=1-3`，只约束许可进程及其低权限客户端，
  不修改 PostgreSQL、站点或业务服务。对已启用非商业预热的入口可设 `OC_POOL_TS_VCPUS=1` 或 `2`，
  仅 root-ts 在预热和主机范围核验后生成一次性、只读的 ts-vcpus 标记。
  标记在提交包和客机磁盘之外；启动器核验属主、目录及文件类型，CPU 取原上限与标记值的较小者，
  无权加核、加内存或执行其他命令。单核 web-ts 实测触发过 780 秒超时，
  web-ts、web-build 和其他任务保留原来的 3 vCPU。
- 仅 site_db_shared 的监督单元可选择 `OC_POOL_STEAL_YIELD=1`。仅上述带标记作业启用：
  观察宿主 /proc/stat 总 CPU 时间（guest 不重复计），约每 250ms 采样；steal 占比达到
  12% 时暂停自己启动的该台虚机一个节拍，重新核验全套准入再继续；没有改探针频率、延迟、
  PSI 或撤销条件。守卫复检由 1 秒加密至 250ms，原墙钟期限继续计时。pool_pace_v1 是让行次数，
  不是派单证据。此方式不能保证上游持续争用时还可分流。
- 更新、回退均须在个人 broker-dispatch 独占锁、香港 ingress-run/deps 锁、VM 已退出、
  无在途 job 时进行。核对旧摘要并备份，先更新 guard、vm-once，再更新 ingress；重新加载
  单元并仅重启接入层，核许可 / 探针、当前进程和实机客机应答。回退先移除本项专用配置并
  恢复备份，恢复许可单元先前的 CPU 掩码。不能用关闭数据库保护换取通过。
- 同机上游争用时可以在空闲维护窗核实并分开 CPU 掩码；香港试点为许可进程 1–3、
  个人冷存储代理 4–11、VM 12–15，业务进程保持原状。仅限此 16 核宿主。替换单元原列表要先
  重置再赋值；以 cpuset.cpus.effective 和实际 PID 为准，不能只看 systemctl 配置文本。

## 个人版离线根编译种子（OCV5-1657）

仅为已批准的个人版非商业隔离 VM 减少每次冷启的重复检查，不是打包结果或门禁证据。
只读根镜像可以选择内置一份基线；无种子时完全沿用原来的客机命令。
不改变工作树 CLI、生产代理、许可守卫、资源上限、请求协议或依赖镜像。

1. 维护方在新加坡受管大编译槽内，从已审核的主干精确提交导出干净目录。
   使用该提交 package-lock.json 对应且与目标节点摘要一致的受信 deps-<lock>.sqfs，
   在该树还原镜像中 deps-paths.txt 列出的每个实体依赖目录（可在私有挂载空间内
   只读绑定，保留内部相对链接）。不得链接外部 node_modules、使用 donor 产物、
   请求方附件、私有 worktree 缓存或未审阅的树。上级目录不能含 package.json 或
   node_modules。校验客机与发布机的 Node 二进制一致、锁文件摘要正确。
2. 在干净导出目录中，使用与要装入镜像的相同受信脚本，执行
   `node --max-old-space-size=4096 <可信脚本目录>/build-v5-worktree-tsc-seed.mjs pool-publish <私有绝对路径>/pool-root-seed.gz`。
   这是全量 TypeScript SolutionBuilder；在内存中完成整个项目图、声明输出与解析探针复验。
   失败不得发布；不覆盖已有文件。将提交、锁、编译器、脚本、种子和镜像 SHA256 记录在维护证据。
   种子包含声明，只能通过获准的个人隔离池维护路径交付，不发送给其他节点。
3. 构建离线根镜像时可给 `v5_pool_image_builder.sh rootfs` 显式指定
   `--root-seed <私有绝对路径>/pool-root-seed.gz`（由 root 持有，单链接，0400）。
   如在原镜像上增量封装，先对副本解包，仅在 /usr/local/libexec 安装同版
   v5_pool_peer.py（0755）、build-v5-worktree-tsc-seed.mjs、v5_pool_seed.mjs 和
   pool-root-seed.gz（后面三个文件均为 0444，全部 root:root），重封只读镜像并逐项验摘要。
   制镜在维护锁外进行。换入和回退时按前节顺序非阻塞取得 broker-dispatch、ingress-run、
   ingress-deps 维护独占锁，再核实没有运行中 VM、job、占用许可且健康检查正常；复核旧、新
   整镜摘要，备份原镜像后在同一文件系统原子替换。只在下一台一次性 VM 生效，不重启业务。
4. 只有 root-ts 配置了种子才运行恢复，客机验证资源属主、权限及固定路径。
   复核 Node/TS、构建逻辑与依赖锁标识，重放正反解析探针、目录和文件内容。
   至多 32 个普通 TS 源的变更或纯新增才尝试全图增量重查，并验证下游声明传播。
   仅客机允许新增：剔除新模块后须精确重现原目录摘要；旧文件和所有负查找不能消失。
   新模块必须被纳入实际项目、读取且由编译器生成声明。环境声明、全局脚本、改名、
   删除、配置、依赖、解析输入变化或种子损坏等未命中，不安装声明，走原冷编。
   发生上述基线漂移后须从新主干重新预制和轮换；不得以修改摘要、触碰时间戳代替。
   输出已有或安装中发生异常则拒绝，绝不混用半份声明。恢复或未命中均须再执行原
   `node_modules/.bin/tsc -b`，两阶段共用一个 780 秒预算。非零与超时不算通过。
5. 从干净工作树运行 `python3 -I -B scripts/v5-build-pool.py --remote-only root-ts`，
   核对请求树、guest 和代理日志里的 rc=0；再用既有 TS 源的变更验证增量。
   无效或持续未命中时检查编译输入是否超出基线，按同一流程刷新或回退，不延长时限。
   除上列离线协议测试外，用 `python3 -I -B scripts/lib/v5_pool_seed_checks.py` 在已安装
   仓库 TypeScript 的环境中单独验证两个真实复合项目、负例和声明传播。
