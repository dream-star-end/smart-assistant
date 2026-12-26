# 个人版受控模拟器节点 · 协议 1

这些文件不是安装脚本。仅在机主指定的、离线、非特权、无业务数据的专用模拟器节点上部署；
不要在日常会话、主网关进程、数据库宿主、个人手机或生产账户内运行。不要开放 ADB、Appium 或模拟器控制台。
没有节点时 web 展示缺少的条件。网页分享、CLI 报告和协议单测均不代表设备验收。

## 固定包入口

* 个人版 master 只执行本机 `/usr/local/libexec/clarvy-android-lab` 或
  `/usr/local/libexec/clarvy-ios-lab`，必须是 root 拥有、组和其他用户不可写的普通可执行文件，
  上级目录也须受保护。由操作员提供固定的私有通道（绑定唯一受信节点和非特权身份，禁端口转发、TTY、代理和任意命令）。
  可用本目录 `relay.py` 作为固定 SSH 入口；不能把仓库工作副本链接到 libexec。
* 节点强制命令仅接受 `probe`、`video <64位小写sha256>`、`start <同样的摘要>`。
  参数不得交给 eval、shell 或解释为路径。以受限用户调用绝对路径
  `python3 -I -B /受控只读目录/worker.py android|ios <以上参数>`。示例 `entry.py`
  在节点通过 SSH forced command 启动（例如以固定的 python3 -I -B /opt/lab/entry.py ios 运行，平台参数由该节点写死）。
  master 侧仅使用 /etc/clarvy-lab/ssh_config 中预先登记的 clarvy-android / clarvy-ios，固定 User、IdentityFile、UserKnownHostsFile 和 HostName，密钥不得进入仓库；服务端禁 AcceptEnv。Python 3.10+、Pillow（支持 WebP 时推 VP8，否则 PNG）及工具都由节点预装。
  operator 设置最小 PATH、专属 HOME、ANDROID_HOME、ANDROID_AVD_HOME 和资源限制。
  在独立进程组/受控服务中运行，断开、超时和异常需联停整个进程树（包括创建新会话的子进程）。
  单实例，启动上限 10 分钟，观看最多 10 分钟。异常断链/未确认清理时保留 state/unconfirmed，
  人工检查进程、临时盘、监听、驱动与池代际后才可恢复，不能简单删除隔离记录后重开。
* 两端不接受浏览器下发应用路径、主机、包名或脚本。节点管理员独立核验测试包来源，冻结只读产物与配置。
  测试包变更后重新检测和授权；此流程不会把任意当前工程自动上传或签名。使用独立的节点服务用户，
  不得复用有云令牌、真实账户、USB 配对或日常目录的身份。

## Android 项目预览（个人版可选扩展）

应用开发右栏「安卓 → 构建当前项目」仅填入草稿。用户发送后，Agent 先确认本会话指定的唯一工程；
不明确先问。只在已登记个人版构建器的环境中，使用 coding-suite 固定只读快照的 scripts/appkit 目录作为 K。
以下两条命令二选一；后者的 SHA 为开发者核准的测试 APK 的完整小写 SHA-256。

```sh
python3 -I -B "$K/android_preview.py" --root "$PROJECT"
python3 -I -B "$K/android_preview.py" --apk "$APK" --sha256 "$SHA"
```

1. **隔离构建**：仅发送已授权的干净源码或独立签名测试 APK（上限 32 MiB），不发送密钥、凭据、用户目录或宿主路径。
   个人版构建入口 `/usr/local/libexec/clarvy-android-build` 对应 `build_host.py`，不是网关内的 shell。
   准备独立的离线、空白、无业务数据的构建根、只读 SDK/JDK 与 `build_sandbox.py`。构建不接触模拟器、ADB 或数据库；
   验签在另一个干净沙箱中进行，不在会话执行项目脚本。Gradle 用预置发行版离线运行 `:app:assembleDebug`，
   需预置匹配插件与全部依赖，且只收一个 debug APK。无外部依赖的纯 Java 工程可走 SDK 编译与临时测试签名；
   不把缺依赖的 Gradle 项目静默改走 Java，不自动下载。仅接受兼容 API 29 x86 的单包、有启动 Activity、
   单签名者且 v2 或 v3 验证通过的 APK；不接收 AAB、拆分包或仅支持 ARM 的原生库。
2. **绑定产物**：工具校验本次输入回执并输出 APK 摘要。成功时将工具首行
   `【设备预览：Android#<APK 的 64 位小写十六进制 SHA-256>】` 原样放在回复第一行，独占一行且不加格式。
   不手填示例、不用源码摘要或包名选包。构建失败、过期或摘要不符时说明原因，重新构建或检测，绝不退回演示包。
   该回执只建议项目包，不表示设备已经启动。iOS 仍走专用 Mac/Xcode 固定包流程。
3. **精确安装**：Android 项目入口在 master 侧需要额外支持 `probe <APK 摘要>`，从私有产物缓存校验有效期和包摘要，
   与固定包的 `probe` 区分；仅部署上面的固定包 relay 不具备项目预览能力。右栏以 `projectDigest` 探测，
   用户亲自核对包名与完整摘要、确认后，`start` 或 `video` 才携带相同的 `approvedDigest` 和 `projectDigest`。
   服务端再次探测并核对，节点只安装该摘要对应的验签副本；不可传入项目路径、包名或任意命令。
   新包不抢占现有实例，释放后需重新确认。Agent 不代装、不发起触控；本人另行启用操作。

部署扩展时，项目入口用 `project_relay.py`，其固定下游为同目录受保护的
`/usr/local/libexec/clarvy-android-node`。在原三种节点命令之外，仅允许
`project-video SHA` 与 `project-start SHA`，不为项目增加通用远程执行或访问目录的能力。
构建器和转发器只共享主机私有的摘要缓存（最多六包，六小时后拒绝读取，下次发布清理）。
项目传输前缀为 APK 长度（4 字节大端）、ASCII 包名长度（1 字节）、包名、APK，之后才是原控制流。
在隔离的非特权设备单元内、租用前调用 `project_input.admit(digest, jobs)`，验证签名、名称、兼容性；
只将返回的包名、已确认摘要和固定临时路径 `project_input.TARGET` 注入本次配置。继续执行
`pin_apk` 和安装前验签，销毁时整体回收临时盘。未扩展的固定包节点不得伪装支持此协议。
手动拉帧的节点可由操作员显式启用 `Options(..., sdk=True, low_latency=True)`；
同一 720×1560 KVM 模板可额外启用 `sdk_gesture=True`，仅允许单次手势或返回。
只通过内部管道传入当前模拟器令牌；不暴露通用 RPC。失败禁重放、禁止改用 ADB 补发；
SDK 接受输入不等于设备执行回执。不改变计划执行、前台确认、手势后新帧确认和设备回收要求。

## 节点侧固定配置

与 worker.py 同目录的 android.json / ios.json 及代码均 root 拥有、不可由执行者修改。
state 是预建的节点用户私有短路径目录（0700），不与池账本或产物目录混用。示例中的摘要须替换。

    {"isolated":true,"app":"org.example.inspection","artifact":"/opt/lab/frozen/test.apk",
     "digest":"<APK SHA-256>","state":"/var/empty/lab-android","appkit":"/opt/lab/appkit",
     "pool":"/var/empty/avd-pool","slot":"test_avd"}

Android：只用本版 appkit 的 device_pool，按其 README 注册唯一 KVM AOSP 模板，分辨率 720×1560，
镜像与 APK 匹配，需 SDK 鉴权截图、Node 20+、JDK/aapt2/apksigner、私有 ADB 和足够的临时磁盘。
未确认 KVM、模拟器身份、APK 签名/摘要、启动组件或前台时不发画面。控制只在服务端显式 enable 且
帧序有效后转发。设备池 /action 接收不等于完成，等待输入后核实的新帧再返回 ACK。

    {"isolated":true,"app":"org.example.inspection","artifact":"/opt/lab/frozen/Test.app",
     "digest":"<bundle_digest>","state":"/private/var/lab-ios",
     "device":"com.apple.CoreSimulator.SimDeviceType.iPhone-13","runtime":"com.apple.CoreSimulator.SimRuntime.iOS-18-2"}

iOS：仅已登记的专用 Mac/Xcode，安装匹配 runtime 及 XCUITest driver。
Appium 仅监听 127.0.0.1:4723 (根路径、单一用户、禁 relaxed security)，禁止自动下载依赖；
需支持 mobile: activeAppInfo 和 W3C actions。只用 xcodebuild 生成的 iPhoneSimulator 单目录 .app，
不接收真机 IPA、符号链接或外部签名服务。管理员在受信目录用 ios_node.bundle_digest(Path(...))
计算相对路径和内容摘要，再对独立副本复核。仅创建新 iPhone 13（1170×2532 像素、390×844 点），
固定自建 UDID，退出 shutdown/delete 该 UDID。左缘返回只是侧滑，不保证每个 App 实现了后退。
配置中的 runtime 必须替换成该机已安装版本。

## 验收

1. 未配置、离线、占用或未通过 probe 时不能启动。核对右栏包名、摘要与审批一致；
   Agent 新回复首行建议对应平台，只在本窗口一次授权后拉起，不能代授操作权限。
2. 实机验收必须记录设备创建、安装、前台、浏览器实际解码帧与操作前后内容变化，
   检验过期帧、换应用、失焦、断线、换会话、停止及空白设备销毁。不要登录或回传原始业务画面。
3. 项目包另验：记录客户端构建回执、右栏探测摘要与实际安装 APK 摘要一致；缺离线依赖、无效签名、
   摘要不符或过期须拒绝，不能自动安装其他包。没有节点实测时只报告已完成的环节。
4. `python3 -I -B scripts/native-lab/test_worker.py` 是离线协议测试，不连接设备。

## 共用受保护节点：无副作用的资源预检（OCV5-1616）

仅适用于 Android、鸿蒙使用同一受保护节点的部署，不改独立 Android 或 iOS worker 协议。
`shared_probe.py` 是**拒绝前置**，不是授权或资源调度：检查双方守护器用的 /var/lib 文件系统、
内存和 Android 的 /run 余量。低于保留线时无标准输出、退出 75；读取失败或未知参数非 0。
通过后仅 exec 原固定探针，保留其签验、互斥、状态检查和退出码；原启动与运行守护仍是最终裁决。

1. 在既有授权节点由运营方核对挂载点、脚本路径与守护阈值。将脚本作为 root 独占、不可由服务用户
   修改的普通文件 `/usr/local/libexec/clarvy-shared-probe` 安装，禁止链接工作树。
2. 主机保留固定 SSH 目标、身份与全部限制。在 `clarvy-android-node` 与 `clarvy-harmony-node`
   仅对恰好一个参数 `probe` 的分支，分别把固定远端命令替换为
   `/usr/local/libexec/clarvy-shared-probe android` 与 `/usr/local/libexec/clarvy-shared-probe harmony`。
   必须在任何 stop-warm 操作**之前**直接 exec 这一跳，不能调度预热、驱逐或清场。占用期间
   返回不可用，待释放后重测，不能跳过原安全检查。启动、预热与项目数据流不走这个脚本。
3. 更新两份项目入口至本版 `project_relay.py`，保留原文件身份和权限。先核实两探针
   在压力下均退出 75、无新设备/预热，再更新 master 与 Web。旧中继会把 75 折叠为一般错误，
   不能将旧鸿蒙节点的 video=true 视为已核对容量。
4. 资源恢复后核对固定包与项目包探针、首帧/操作/回收和原守护记录。只读探针不代替实机验收。
   回退按相反顺序切回留存的原版文件；不得修改保留线、清理隔离记录或抢占现有设备。
