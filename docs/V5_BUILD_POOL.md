# 个人版：隔离编译预检池（OCV5-1466）

## 入口与边界

在个人版 admin 容器、共享卷独立工作树根目录使用。示例：

    python3 -I -B scripts/v5-build-pool.py protocol
    python3 -I -B scripts/v5-build-pool.py web-ts
    python3 -I -B scripts/v5-build-pool.py --local kernel

profile 只有 root-ts（根 tsc -b）、web-ts（前端类型检查）、web-build（含类型检查的前端构建）、
gateway（容器网关打包）、protocol / kernel（各自完整包单测）。不接受任务脚本、任意参数、路径、
远程地址、令牌或数据集。**只预检，不保证在请求树留下构建产物**。需要 dist、声明文件或正式证据仍用原命令；
既有合并门、正式发布、签名、数据库、切流和验收不读取这里的结果。原始 npm 命令不被劫持。

- 未暂存改动、未跟踪输入、依赖/版本无法辨认时会直接本机验证；不会替用户暂存修改。
  想共享时先自行审阅并仅暂存预期文件。git write-tree 只读取当前索引生成树对象，不创建提交。
- 仅相同 base、索引树、锁文件、Node/npm/TS、profile 和模式的**重叠**请求合用一次执行；
  结束之后重新请求必跑。私有目录内至多 256 个 flock 桶；碰撞会排队但不共用结果。
  先在容器内汇合，再向宿主请求计算槽。所有本机执行均以正常明文命令走 host 资源门。
- 缺槽、未配置、拒绝、传输中断或 VM 被抢占时改走个人机；已收到的非零退出码（包括 75）
  直接失败；应答畸形、任务错配、版本漂移不得视为通过。个人机也无容量时遵循原排队/退避语义。
- 多树冷编译另外自动保留近来确实命中过的 TS 快照；仍做完整探针重放与真实 tsc，
  缓存时间只参与淘汰选择。此优化不依赖预检入口。

## 远端默认不启用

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

## 离线检查

    python3 -I -B scripts/lib/v5_pool_client_checks.py
    python3 -I -B scripts/lib/v5_pool_peer_checks.py
    python3 -I -B scripts/lib/v5_pool_guard_checks.py

上述用例已接入 v5WorktreeNew.test.ts。它们验证协议与状态变化，不是生产 VM 验收。
