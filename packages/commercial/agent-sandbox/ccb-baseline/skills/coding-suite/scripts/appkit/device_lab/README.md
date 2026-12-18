# 从简 · 真机调试台

工具运行在与手机通过 USB 或可信局域网连接的电脑上，不是云端设备池；支持 Windows、Linux 或 macOS、Python 3.10+（仅标准库）。请使用你控制的单屏测试机，不要在日常账号、敏感业务或生产设备上测试。工具不安装 SDK。工作目录、PATH 和工具链应可信，与待测工程及签名目录隔离。勿开启远程调试、端口转发、共享浏览器或网络代理。使用前关闭通知、悬浮窗、分屏、键盘及其他可能遮挡的内容。

## 1. 启动连接向导

- Windows 标准包：安装 Python 3.10+ 后解压，双击 device_lab 目录的 Start-Device-Lab.cmd。另行提供的 Windows x64 便携包内置官方未修改的 CPython，保留 runtime 目录，启动前请阅读 NOTICE.txt 与 runtime/LICENSE.txt。两种均不含手机 SDK。无需管理员权限。只能从可信来源解压在当前用户的本地私有目录，不能在下载压缩包内直接运行。
- macOS / Linux：在解压根目录执行 python3 -B device_lab desktop 并在同一电脑打开终端显示的临时地址。Windows 也可用 py -3 -I -B device_lab\__main__.py desktop。向导和控制台都仅监听 127.0.0.1，不要转发链接、共享目录或终端窗口。连接前后各默认 5 分钟。
- 在启动前安装/配置本机官方工具。Android 的 adb 来自 Platform Tools，可放到可信 PATH 或设置 ANDROID_HOME；鸿蒙 hdc 来自 DevEco，可在 PATH 或 HDC_HOME 下。可选安装 APK 时还需 Android Build Tools 与 JAVA_HOME；Windows 直接用 java.exe 和 lib/apksigner.jar，不运行 .bat。更改环境变量后重启客户端。
- 在本机向导选择系统和连接方式，输入目标包名并明确独占授权。USB 需手动列出、选择已就绪设备。不要向远端发送配对码、本机调试地址、设备编号或原始日志。

### 无线调试

仅在可信局域网内填写手机显示的私网 IPv4:端口，禁止主机名、公网、回环、自动扫描、开放公网服务。只支持 10/8、172.16/12 和 192.168/16 网段中的单台设备地址，不接收末段 0 或 255。不要使用访客 Wi-Fi 或不可信网络。防火墙或 AP 隔离阻止连接时，优先回退 USB，不关闭防火墙。
- Android：在支持无线调试的设备上开启该选项。首次选择“使用配对码配对设备”，在本机向导展开配对并填写**配对地址**和六位码。核对本机授权，配对完成后回到无线调试主页，填写**连接地址**，这两个端口通常不同。客户端用标准输入向 adb 传码，不将其放入命令行。不会主动开启传统 adb tcpip 端口。不要使用未知设备、传统未加密调试端口或自动发现别名。
- 鸿蒙：仅连接已手动授权、已提供可用无线 HDC 端点的开发设备。客户端不切换 tmode、不重启设备、不修改授权策略，不支持的机型请用 USB。不要假设 HDC 和旧版 ADB 的链路加密，避免敏感数据。
- 结束会话会尝试只断开本次明确新建的连接。此前已存在的、SDK 自行建立的、配对建立的或归属不确定的连接不会擅自断开。断电、强制关闭及超时需在手机核对状态。配对信任关系会保留，请在手机中按需忘记电脑并关闭无线调试。不要与其他调试工具共享同一台测试机。
- 命令行（可选）：Android 首次用 python3 -B device_lab pair --target android --address 配对IP:配对端口，按本机无回显提示输入码。将下方 open 命令的 --device "$ID" 替换为 --connect "$ADDRESS"，ADDRESS 为连接地址，鸿蒙改 --target harmony。Windows PowerShell 将 python3 -B device_lab 换为 py -3 -I -B .\device_lab\__main__.py，或便携包的 .\device_lab\runtime\python.exe -I -B .\device_lab\__main__.py。

### USB 数据线

Android：安装官方 Platform Tools，将 adb 所在目录放入 PATH；用 USB 数据线，在开发者选项开启 USB 调试并在手机核对本机指纹后允许。鸿蒙：安装官方 DevEco 工具链，将 hdc 所在目录放入 PATH，在设备开发者选项中允许本机调试。先由开发者手工安装匹配设备 Profile 的 HAP，不通过本工具自动安装 HAP（hdc 可能覆盖已有应用）。

在解压后的目录执行（鸿蒙将 android 换为 harmony）：

    python3 -B device_lab devices --target android

仅在本机查看编号。只选择标记为 ready 的目标，unauthorized 需在手机核实授权，offline 需重新检查连接。不自动选择第一台设备。只有本工具同一用户下的会话共享排他锁，仍需手动确保其他工具没有并发控制。

## 2. 开启短时会话

将示例设备编号、包名改成你已获授权的真实值；巡检示例包名 org.clarvy.inspection。--isolated 是你对授权和独占环境的确认，不创建沙箱。

    ID='替换为完整设备编号'
    python3 -B device_lab open --target android --device "$ID" --app org.clarvy.inspection --isolated

鸿蒙默认 EntryAbility，若不同请传 --ability 自己的入口。默认 300 秒，--duration 设 1 到 900 秒。命令只监听 127.0.0.1 随机端口。用同一电脑的浏览器打开终端显示的完整地址；它含临时授权，切勿转发、记录、录屏或粘贴到对话。刷新不会保留令牌，需要重新在本机打开原地址。浏览器历史或剪贴板也要妥善处理。

## 3. 操作边界

先启动目标应用或手工打开，点「开始预览」，默认只读，最多每秒 2 帧。「允许操作」后单击、拖动或返回；不提供命令控制台、键盘注入、自动授权或后台录制。服务在截图前后与每次输入前核实目标前台；前台、设备、坐标、帧时效异常会拦截。不同 ROM、系统语言与窗口格式可能不兼容。前台检查与实际触控间仍有竞态，系统栏和通知也可能出现，不可作为安全隔离。请勿触碰系统区域或执行支付、删除等操作。切出窗口会停止网页预览；点击结束会话或在终端 Ctrl+C 关闭本地服务。中断不能撤销已发往设备的命令。

「查看诊断」只统计当前日志关键词，不是唯一崩溃数。Android 统计目标独占 UID 最近最多 200 条 main/crash 标记；鸿蒙统计当前主进程 PID 可读取条目。无法定位进程、权限不足、系统日志轮转时会缺失；不会清空日志。屏幕可能包含敏感内容，设备自身可能生成日志。鸿蒙截图使用随机 /data/local/tmp/clarvy-*.png，正常流程逐个清理，意外断线需核查本次残留文件。

## 4. 可选：Android 首次安装

还需可信 JDK、Android Build Tools 中的 apksigner 与 aapt2。核对 Android 版本、CPU 架构和独立可信来源的 SHA-256；不得从未知来源拿包。工具在私有临时目录固定快照、校验 v2/v3 和包名，仅处理单个 APK，不接受拆分包。只允许未安装过的包，拒绝覆盖、降级和自动授予权限。安装需要页面勾选并手动确认，不会自动启动。命令和报告不确定时先在真机核对，不盲目重试。

    APK='/绝对路径/已签名.apk'
    SHA256='替换为已核准的64位小写摘要'
    python3 -B device_lab open --target android --device "$ID" --app org.clarvy.inspection --artifact "$APK" --digest "$SHA256" --isolated

断开后关闭手机调试、撤销不再使用的电脑授权。iOS 控制未接入。使用示例或单元测试不等于真机通过。
