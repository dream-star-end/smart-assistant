# 个人版受控模拟器节点 · 协议 1

这些文件不是安装脚本。仅在机主指定的、离线、非特权、无业务数据的专用模拟器节点上部署；
不要在日常会话、主网关进程、数据库宿主、个人手机或生产账户内运行。不要开放 ADB、Appium 或模拟器控制台。
没有节点时 web 展示缺少的条件。网页分享、CLI 报告和协议单测均不代表设备验收。

## 固定入口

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
3. `python3 -I -B scripts/native-lab/test_worker.py` 是离线协议测试，不连接设备。
