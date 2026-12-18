# 从简 · 云端模拟器和自动化设备池

这是自有隔离节点上的本地执行工具。云端会话调用授权节点内的 Python 工具，不注册外部云账号，不上传程序，不监听公网端口，不支持跨租户共享或多节点分布式锁。一个节点一个受信用户和一个长期私有状态目录。不要把节点控制文件、设备编号、模板路径、调试链接或 APK 密钥写入对话或版本库。未配置的设备不能宣称可用，idle 仅表示未租用。

## 最短路径：批量 Web 验证

以下命令在已授权的 Linux 独占运行环境执行。Python 3.10+、可信 Node 20+、Playwright Core 和 Chromium 需事先具备。不要从待测工程内加载执行工具。示例 K 是 appkit 的绝对路径（平台安装版为 /run/oc/claude-config/skills/coding-suite/scripts/appkit）。下载包可在解压根目录设置：

    K="$PWD/appkit"
    POOL="$K/device_pool"
    STATE="$HOME/.clarvy-pool"
    export PLAYWRIGHT_CORE_PATH="/绝对路径/playwright-core"
    export CHROMIUM_PATH="/绝对路径/chrome"
    python3 -B "$POOL" init --state "$STATE"
    python3 -B "$POOL" status --state "$STATE"

init 只在首次运行执行，默认注册 phone、tablet、desktop 三个浏览器配置，容量 2。状态目录应在本机私有磁盘，不可在待测项目、同步盘或共享目录里。不要用多个状态目录变相突破机器容量。每次任务必须使用未存在的输出目录。测试输入是静态构建目录与独立的声明式用例，详见 ../checkloop/README.md。不要将登录态、密钥、用户数据或其他私密内容放入用例。

    python3 -B "$POOL" run --state "$STATE" --isolated --parallel 2 \
      --slot phone --slot tablet --slot desktop \
      --root "$WEB" --cases "$CASES" --out "$NEW"

只测 Web 手机页面不等于在 Android 或 iOS 原生系统运行。固定配置：phone 390×844、tablet 820×1180（移动视口与触摸），desktop 1440×900（桌面）。每个槽启动独立 Chromium 进程与私有临时目录，每条用例独立浏览器上下文。仅从冻结的本地静态文件提供响应，不接收开放 URL。浏览器拦截不是安全沙箱；只在无其他租户、无密钥且由系统限制资源和网络的专用节点运行可信测试内容。--isolated 表示已核实这些条件，不能代替隔离。

可选 --capture 在通过后保留每个 Web 槽第一条用例的终态、以及 Android 模拟器指定应用前台截图。仅用于已获准、不含隐私的样例，不对专属真机截屏。默认不开启。Android 截图会忽略上下系统栏，若中间区域仍似空白，重新检查前台并有限重采；始终无内容则报 avd_capture_blank，不把启动底色当成应用画面。此检查不证明界面功能正确，纯色目标可不选截图。查看输出目录内 summary.html 或 report.json。工作台「云端设备池」可本地核对 JSON。报告只含别名、目标类型、检查标识、摘要、耗时与回收状态；槽名与检查名只用匿名代号，不能把设备编号、机密或用户标识当名字。截图必须先审查再分享。

## 自定义设备

由开发者在节点准备全新配置并用 init --state "$STATE" --config "$FILE" 注册。配置不是从待测项目读取的。示例（只保留已实际授权的槽；替换占位值）：

    {"schema":"clarvy.slots/1","capacity":2,"slots":[
      {"id":"phone","kind":"web","profile":"phone"},
      {"id":"avd29","kind":"android-avd","avd":"MyTestAvd","port":5554,"accel":"kvm"},
      {"id":"lab_a","kind":"android-device","serial":"REPLACE_USB_A"},
      {"id":"lab_h","kind":"harmony-device","serial":"REPLACE_USB_H"}
    ]}

不要为未接入的设备编造 serial。实名设备标识仅保存在开发者自己的私有配置。配置最多 12 槽、容量 1–4；每个槽在一批中最多出现一次。不同模拟器应使用不同的专属模板和偶数控制端口（5554–5584，另保留相邻端口），禁止使用日常开发实例或用户数据镜像。请在停止调度并核对所有租约后再由维护人员调整 slots.json。配置发生变化时，在用或隔离中禁止重配。

### Android AVD

限已授权的独立 Linux 节点，有读本进程 /proc 套接字归属的权限；优先使用预先具备可用硬件加速的主机。ANDROID_HOME 内须有 emulator/emulator、platform-tools/adb 与 AOSP default x86 或 x86_64 系统镜像。ANDROID_AVD_HOME/<名称>.avd/config.ini 指定 image.sysdir.1=system-images/android-29/default/x86/ 这样的相对路径及屏幕参数。只提取白名单硬件信息，新建一次性空白实例，不导入用户数据、密钥或快照。不要使用含账号或生产配置的模板。节点还要有 JDK 和可信 Build Tools 的 aapt2、apksigner，可通过 PATH 提供。不会下载镜像或切换宿主权限。

    python3 -B "$POOL" run --state "$STATE" --isolated --slot avd29 --require-kvm --timeout 300 \
      --app "$BUNDLE" --allow-install --apk "$TEST_APK" --digest "$APPROVED_SHA256" --out "$NEW"

明确授权后才在新建实例上安装。检查已知摘要、签名格式和包名；仅有签名不表示来源受信，必须事先确认测试身份。应用 ABI 和最低 API 要匹配。私有 ADB、端口归属、AVD 名、系统版本、架构、启动完成、目标不存在均通过后才能安装。使用禁止替换参数，不自动授予权限。检查启动回执、前台与进程后清理本次实例。通过只证明本轮启动与前台，不证明业务功能通过。无加速节点如确需兼容性测试，可由节点管理员明确选用 accel=off 并仅对该任务设置 ANDROID_I_WANT_MY_TCG=yes（若官方 SDK 支持），冷启动可能超时，不能将进程或控制台在线视为系统已开机，不可自行向容器透传宿主 KVM。

#### 硬件加速与节点边界

工作台选择 Android AVD 时默认要求 KVM。下面三个条件不可互相替代：

1. 管理员先在独立、无外网、非特权的 x86 Linux 节点为本次执行身份配置可用的 KVM；虚拟机内还需外层提供嵌套虚拟化。在**与任务完全相同的身份和环境**下执行 `"$ANDROID_HOME/emulator/emulator" -accel-check` 检查可用性。节点不能附带日常会话目录、云令牌、宿主控制套接字或签名私钥。不要使用特权模式、修改设备权限或在运行中给会话容器扩权。
2. 使用上例的 `"accel":"kvm"` 专用槽。即便省略命令行开关，该槽也只用 `-accel on`，不继承软件模拟开关。`run --require-kvm` 另在派发前拒绝无 AVD、自动模式或软件模式的组合。原有 `auto`、`off` 保持兼容，不提供 KVM 实跑证明。已有配置请由维护者在停用且无租约或隔离时更新，不另起第二个状态库绕过容量。
3. 调度器先以当前用户核对设备与 KVM API 12（`kvm_api`）；只在 AVD 启动完成、验证系统身份后，核对本次模拟器进程持有的 VM 和 vCPU 句柄（`kvm_active`），两者都通过才允许安装。权限不足或 API 异常返回 `kvm_unavailable`；看不到实际句柄返回 `kvm_unconfirmed`。两种情况均阻塞，不降级。报告中的这两项不能代替应用启动、前台、截图或清理检查。外部 JSON 仅为运行方记录，并非可信硬件远程证明。

单槽资源参考：2 个虚拟 CPU、1024 MiB 客体内存，另计宿主图形、签名校验等开销。模拟器可能将数据分区扩至 6 GiB 并预检约 7.2 GiB 可用空间。准备至少 8 GiB 独占临时盘，设置短路径 `TMPDIR`，不要把大镜像放在小容量内存盘。若 `avd_process_exited`，请先检查同一节点的临时盘、模板和镜像。运行后确认槽回到 idle、临时目录与私有监听已回收。严禁把 ADB 或模拟器控制台对外发布。

### 专属真机

只针对登记的、本人已授权且独占的 USB 设备。运行 run --slot lab_a --app "$BUNDLE" 时只读检查两次目标前台状态，不安装、不启动、不接管、不截屏。鸿蒙同样要求先由本人安装符合设备授权的 HAP。请使用先前 device_lab 的 SDK 环境。不要让设备承担支付、解锁或涉及个人数据的自动化任务。

确需交互回归，必须由开发者在连接设备的同一台电脑上，使用交互终端另行执行：

    python3 -B "$POOL" review --state "$STATE" --isolated --slot lab_a --app "$BUNDLE"

浏览器只连本机回环地址，默认 300 秒，不共享链接，不做公网映射或隧道。该操作借用同一台设备的独占租约，回放前仍需逐项核查、确认授权。运行结束只代表会话关闭；业务结果以 device_lab 的匿名回放报告为准。不要上传导出的本地手势计划。无线连接应单独按 device_lab/README.md 在开发者端操作，本池不自动扫描或连接网络设备。

## 失败、取消与恢复

- --parallel 不超过池容量，--wait 为槽位繁忙时每项最长等待秒数（0–120），--timeout 为每项执行时限（5–900 秒）。同一批的其他目标不因单项阻塞而丢失。返回码 0 全部通过；1 存在实际失败；2 环境不足、资源冲突、未授权或清理不明等阻塞。混合结果须逐项核查，不能只看总状态。
- 使用 Ctrl+C 请求取消。清理过程可能比执行时限略长。不可强杀整机上的同名进程。SQLite 事务与代际号保证同槽不重复租出；每 12 秒续租、45 秒过期。进程中断后下次读取会将过期槽隔离，令牌失效，隔离仍占用容量，不自动强制回收。若状态目录不可用，请停止调度，人工排查后再恢复。
- status 列出槽、代际、状态和短期任务号。不输出设备原始 ID。只有本人核查相关进程、端口、临时目录、设备残留均已清理，方可针对同一代隔离槽运行：

    python3 -B "$POOL" recover --state "$STATE" --slot "$SLOT" --generation "$GEN" --cleanup-confirmed

- 不要移除数据库、冒认清理或用旧代际强制复位。池不提供任意远程命令、调试公网代理、外部算力购买或多租户安全隔离。iOS 仍需开发者自有 Mac 与单独的执行适配。
