# 个人版鸿蒙模拟器 · 节点契约

仅供已授权的个人版自有节点，每个实例严格限定一个应用，内置从简演示与下述项目入口分离。不是通用远程设备控制接口。SDK、系统镜像、可执行工具链、应用包、账号和私钥均不随代码分发。未配置时只显示未就绪，不应在普通用户容器或平台主进程直接启动 Emulator。

## 运行边界

1. Master 仅对个人版专属能力且通过 JWT 和实时账户状态校验的机主开放。节点运营方提供固定的 /usr/local/libexec/clarvy-harmony-lab 可执行文件（root 所有，不可由组或其他人写，不允许符号链接）。不得在用户工作区解析可执行路径。该程序无参数，无用户环境变量，只能连接由管理员预先绑定的受限节点入口；不接受地址、脚本、上传文件或设备 ID。未获授权时不安装。跨进程和蓝绿版本互斥由节点的独占锁提供。
2. 节点入口须以既有授权方式校验本地只读缓存：官方 Linux Emulator 26.0.1.200、HarmonyOS 手机 6.0.0.48 Release / API 20、root 锁定摘要的单个 HAP。入口在独立临时根目录内准备 /clt、/appkit、/app/clarvy.hap、/app/approved.sha256 和 /dev/shm/slot/SDK。不接受用户上传的摘要文件，不自动接受协议。SDK 使用官方验证过的镜像，临时数据按会话销毁。缓存不得包含签名或真实设备资料。
3. 节点入口必须保留独立看护、进程组联停、到期清理和备份避让。共享数据库机参考上限：8 核、10 GiB、禁交换、低权重、磁盘 32/12 MB/s，空闲内存不低于 5500 MiB。就绪进程单次 250 ms、只读 SELECT 1 单次 120 ms 或连续两次超过 35 ms、主要服务失活、备份或压力异常即联停；具体阈值仅可由机主配置。看护、资源隔离和独占锁未就绪，不得运行。
4. 独立动态低权限身份、KVM、私有 IPC 和网络（仅 lo）、无任何数据库/宿主凭据和公网端口。在临时根中只读提供本目录下的 worker.py、interact.py、sandbox.sh，以及 coding-suite 的 AppKit 及其依赖。启动 /bin/bash /appkit/sandbox.sh，stdin/stdout 对接受控管道。所有子进程在同一个可回收的服务组内；节点包装器在断开或服务异常时负责回收整个组，不靠单个 shell 退出清理。不要把控制通道暴露为通用 SSH 或 shell。
5. 仅空白实例首次安装，不自动授权系统权限、输入文字、登录或签名。只使用 720×1560 的主显示器，点击和滑动排除顶部 80 与底部 70 像素并核对窗口边界。失去目标前台或 KVM、HDC 绑定异常、错误图像、断流，立即停止。每次预览独立确认是否启用手势，过期帧及越界操作不回放。

## 验收

在应用开发 → 开发者工具 → 鸿蒙模拟器打开。确认安装后检查分配 / 系统启动 / 安装 / 打开应用与首帧。第二个窗口不能抢占；确认只读时无输入，启用后手动点击、短滑动、返回以及应用失焦，不得传回系统桌面。检查关闭面板、断网和监控故障后节点锁与临时文件回收，核对数据库服务连续性。未完成真实手势与资源回收验证不得标记上线验收。服务端协议测试、UI 测试和手势白名单测试不替代本步骤。


## 启动与画面调度

- 节点侧可在受控环境把**未启动的空白系统镜像**制作成独立校验的压缩块。由已批准的官方归档生成，逐块解压回读与原文比较，完整校验所有 ZIP 项，再由操作方锁定索引。每次启动校验运行文件、索引和所有压缩块，恢复到独立的临时内存盘。不得缓存已启动系统、应用数据或截图，校验失败不启动。保留原始包作为人工回退。
- 工作进程并发进行只读设备绑定与前台检查，画面采集前后两项都要成功。画面变化或刚收到操作时缩短等待，长时间不变则降低频率；命令到达立即唤醒等待。只发送新采集的实帧；帧间隔不是视频帧率，驱动回执不代表已经完成页面切换。

## 独立实时视频入口

- 在个人版 Master 安装独立固定入口 `/usr/local/libexec/clarvy-harmony-video`，其所有权、认证、独占锁、PG 联停、临时目录和资源上限与截图模式相同。两个入口共用节点锁。视频未就绪时请保持入口不存在；撤下该入口即可让新会话走原截图路径，不需要改数据库。视频应单独绑定只读校验清单，绝不能让额外的动态库成为截图模式的依赖。
- 在受信任的 Linux x86_64 构建机使用发行版的 libvpx、libyuv、libpng 和 libxcb 开发包。示例：`cc -O2 -fPIC -shared -Wl,-z,relro,-z,now,-z,defs -Wl,-rpath,'$ORIGIN' video/encoder.c -o capture.so -lvpx -lyuv -lxcb -lpng16`。部署前检查直接和间接依赖（包括 JPEG），只在隔离根内提供运行库。禁止在数据库系统上安装编译工具或改动系统库。
- 在临时根中以只读方式提供 /appkit/video_worker.py、/appkit/video/{worker.py,window.py,capture.so} 及所需库；worker.py 是与截图共用的启动代码。复制一份 sandbox.sh，仅对视频入口增加私有运行库目录并将末尾改为执行 /appkit/video_worker.py。新增文件全部写入视频清单。仅当 HAP、SDK、WMS 前台、KVM/HDC、X11 窗口的宿主进程和 SDK 校准图都符合要求时才发送 VP8；校准图不外发。前台校验在独立线程运行，未通过后验检查的帧禁止离开隔离区。输入只接受连续相同的近期原始画面，操作后清空队列并从新关键帧开始。
- 仅安全上下文且支持 WebCodecs VP8 的浏览器选择 video。watch 是同源、不可缓存、无 URL 参数的单读者 POST，20 字节大端帧头后是单帧原始 VP8。启动中零长度状态包不是画面；只有绘制到 Canvas 的帧才可操作。每 12 秒发送一次不含图像的 renew，重新校验活跃账号。浏览器失焦、解码失败、积压、前台切换或断开后必须结束当前会话，不自动创建另一台设备。
- 验收应统计 VideoFrame 实际绘制而非网络包数，至少 30 帧连续、尺寸 540×1170、关键帧和增量帧并存。验只读与第二窗口互斥、点击进入指定页面、拖动、返回和失焦回收。使用隔离测试账号状态，不记录任何帧、账号或会话 ID；核对服务启动时间、重启数、锁和临时目录。


## 当前项目预览（可选，个人版）

1. 应用开发模式主 Agent 在可信 AppKit 版本目录执行
   `python3 -I -B "$K/native_preview.py" --capabilities` 和
   `python3 -I -B "$K/native_preview.py" --platform harmony --root "$PROJECT"`；
   Android 用 `--platform android`。入口存在不代表节点空闲，只有当前产物通过探测才能申请安装。
   鸿蒙只接收完整自包含、无凭据的 Stage 单 entry 工程（≤32 MiB、4096 个文件），不导入二进制 HAP。
   工程显式设置 targetSdkVersion 为 6.0.0(20)，兼容 API 12–20，phone、exported 启动入口、
   entity.system.home 与 ohos.want.action.home。无第三方运行时或 .so，仅允许无权限或
   INTERNET、GET_NETWORK_INFO、VIBRATE 子集。模拟器无外网，未签名 HAP 不能用于真机或上架。
2. 独立的个人版构建入口 `/usr/local/libexec/clarvy-harmony-build` 对应本目录 build_host.py。
   操作员预置 root:0700 的 /var/lib/clarvy-harmony-build，包含 native-lab/build_host.py 的只读副本
   isolated_build.py、授权官方 CLT 离线只读 sdk.sqfs（/clt/command-line-tools，无密钥）及干净的 root。
   根内准备只读 /runner.py（build_sandbox.py）、/project_hap.py、Python 3.11+、基础工具与依赖。
   编译和检查使用两个不可联网的独立 DynamicUser 临时单元；校验阶段不挂载 CLT。
   工程脚本只在构建单元运行。失败时最多透出相对源位置，不向会话转发原始日志。
   主机以包 SHA-256 缓存最多六个 HAP，六小时过期。此检查验证结构、资源、权限和可启动目标，**不是验签**。
3. 项目入口 `/usr/local/libexec/clarvy-harmony-project` 是 native-lab/project_relay.py
   的受保护副本，由固定入口路径决定平台。上游仅允许 probe / project-start / project-video 加完整摘要。
   私有固定下游 `/usr/local/libexec/clarvy-harmony-node` 对接受控执行节点，不接受用户命令。下游 probe
   无参数，在同一独占锁上检查节点可用性，返回 protocol=1、platform=harmony 和 video 布尔值。
   后两种命令携带摘要与固定二进制前缀（包长 4 字节大端、ASCII 包名长 1 字节、包名、原包、控制流）。
4. 节点保留原视频单元的独占锁、PG 保护、网络/资源限制和全量只读清单，增加独立的项目清单与启动脚本，
   绑定 PREVIEW_MODE 与 PREVIEW_DIGEST，在 /appkit/project 放置 project_entry.py、worker.py、
   project_hap.py 及 native-lab/project_input.py。准备屏幕后只执行项目入口，不调用预装包入口。
   暂存于本次 /work 私有内存盘，接收、解包检查和安装前校验摘要。安装后从同一 HAP 派生的 bundle、
   entry 和 ability 校验前台，失焦、退出或过期即停止。禁止失败时转入固定演示包。
5. 前端只将当轮构建回执作为预览建议。本人核对应用 ID 和 SHA-256 后确认安装；手势授权独立。
   两端各自保存候选，活跃实例不热换包。验收应覆盖改版、新旧包错配、拒绝/过期、实帧、交互及联停。
