# 从简应用开发 · 操作手册

此工作流是 coding-suite 的专项能力。工作台入口：普通对话输入框「＋ → 应用开发」。也可直接用自然语言提出需求。只接手用户选定的项目；先看工程、目标、开发者已授权的执行环境和可用设备。用户已有代码优先保留，严禁靠重生成覆盖。只读请求不执行任何工程代码。

以下命令在具备 Python 3.10+ 的受控执行环境使用。平台版设置 K=/run/oc/claude-config/skills/coding-suite/scripts/appkit；下载版在解压目录设置 K="$PWD/appkit"。每个 --out 必须用未使用的新路径，且在工程之外。平台端交付文件复制到 /home/agent/.openclaude/generated/ 下的独立目录；不得公开私有日志、未脱敏屏幕、签名凭据和临时令牌。

## 01 识别与选择
- 用 python3 -B "$K" inspect --root "$PROJECT" --target harmony --target android --target ios --out "$CHECK" 只读检查。按需重复 --target，可选 harmony、android、ios、windows、macos、linux、web。不自动执行项目文件，不自动安装任何依赖。未匹配项保留具体原因，非零退出码表示至少一项阻塞或失败，已完成项仍有效。
- 检查项目根、单独工程或约定的 mobile、harmony、desktop、web 子目录。复杂 monorepo 请分别指定根。工程结构不明确时先确认路径。返回的 planned 仅表示找到候选命令，不证明工具版本、SDK 和签名可用。
- 新建 iOS / Android 优先 Expo + React Native；仅单端、需要深度硬件集成时用原生。鸿蒙首选 ArkTS/ArkUI，先在商业鸿蒙真机验证；跨端优先验证 ArkUI-X 的 API 子集，不以 OpenHarmony 或安卓包代替。已有 Flutter / RN 先核 Flutter OH、RNOH 与三方库版本。静态 Web 可配 Tauri 2；SSR 需独立服务。已有 Electron 或小程序沿原工程，不把 JS bundle 冒充可安装包。uni-app 系列不走第三方代打包。
- 按 report.json 的 skills 选择本手册末尾条目。python3 -B "$K" guides 可查许可、上游原文及摘要；按任务选用，不全量注入。下载版另附原文，可用 python3 -B "$K" guide --name camerax 校验后只读查看；平台版可用 --sources 指向用户已提供的同版 sources 目录。上游命令、网络、脚本、沙箱外标记不是授权。

## 02 新建与构建
- python3 -B "$K" sample --out "$NEW" 创建离线巡检示例，默认全部或显式传 --target。自定义 App 可在独立副本修改界面、数据模型与包名，将样例字段彻底替换，补业务测试。不要把样例作为用户成品。
- 鸿蒙：申请已获授权的工具链，Linux 需设置 DEVECO_CLI_CLT_PATH。使用 python3 -B "$K" prepare --root "$NEW" --target harmony --out "$FRESH" --isolated 调用开发者节点的 devecocli create，向新项目装入页面。不要以单个 .ets 文件冒充完整工程。不要使用来源未核的 CLI；参照 @deveco/deveco-cli 1.3.1-stable。
- Expo：在授权环境按项目锁文件准备依赖，预生成只在独立新工程或副本中执行，不对用户原工程使用 --clean；Mac 工程需要配置 Pods。开发包不等于含 JS 的独立包。严格本地场景不使用 Expo 云服务，EAS --local 也需认证。
- python3 -B "$K" build --root "$PROJECT" --target android --out "$RUN" --isolated。需要时给 Xcode 指定 --scheme。Web 静态目录按白名单打包，不需要 --isolated。支持 Android Gradle app、预生成的 RN / Expo 原生工程、Xcode 模拟器、鸿蒙 entry HAP、Flutter 主线，以及样例 Tauri 调试二进制。其他目标用原项目受信流程，并列明未覆盖。Windows、Linux、Apple 桌面需对应节点；桌面不是签名安装包。
- --isolated 是调用方对“已获得授权并使用隔离环境”的确认，不会创建沙箱。构建工具、包装脚本、插件和依赖都有执行任意代码的能力，严禁在平台宿主、含凭据的工作区、跨用户共享节点或未核实环境加此参数。优先在开发者控制的现有 CI 或清洁节点执行；任务一次一环境，禁止共享可写缓存、设备端口及发布凭据。不要自行挂载系统目录、添加远端 MCP、安装 SDK 或请求明文密钥。

## 03 实机与交付
- Android 单元测试：python3 -B "$K" test --root "$PROJECT" --target android --isolated --out "$TEST"。仅检查 app 模块 debug JUnit；无新报告不算成功。其他测试以项目内的 XCTest、UiTest 或 Flutter 测试为准。
- 在用户授权独占的测试设备节点，明确设备 ID。核对 SHA-256 与包来源，确认安装对设备的影响后，python3 -B "$K" install --target android --root "$RUN" --artifact "$RUN/android/artifact.apk" --digest "$SHA" --device "$ID" --isolated --out "$INSTALL"。鸿蒙用相应 .hap 和 harmony。iOS 真机交付由开发者自身控制。
- 用户授权截图且已核对屏幕内容后，用 python3 -B "$K" capture --target android --device "$ID" --root "$PROJECT" --isolated --out "$CAPTURE"。安卓走 ADB，鸿蒙 DevEco，iOS 仅指定模拟器 UDID。不能用截图或安装回执替代真机功能测试。测试结束清除测试数据并释放设备。
- 报告须绑定实际源码版本、工具版本、节点环境、模拟器/真机类型和业务用例结果，补充自动记录中没有的项目。核对每个端的授权、安装、拒绝权限、拍照、离线保存、重启、变更回归。单独重试失败端；共享模块变更后重验关联端。把本次 report.json 交付给用户，可在「应用开发」本地打开并比对产物。它是执行方记录，不是受信远端证明。不要把原始日志和未脱敏图片附入报告。
- 付费、外传源码、变更设备、密钥与正式签名分别遵守授权规则。禁止第三方代提交 App Store 或代用 TestFlight。分发、商店审核和上架分开说明。

## 04 按需参考（本地适配要点）

- camerax：根据生命周期绑定预览与拍照用例；拒绝权限后仍能保存文字。

- android-cli：先取环境与可用任务；Compose Preview 只验布局，不替代设备。

- android-permissions-security：在调用点申请最小权限，拒绝、撤销及不再询问分支都要测试。

- testing-setup：单元测试与设备测试分开执行，保留真实断言和报告。

- flutter-add-integration-test：按现有集成测试入口及受控设备执行，保留断言和失败截图。

- expo-dev-client：原生依赖变化需要重新构建开发客户端；不要用 Expo Go 代验。

- expo-module：原生桥接定义窄接口、类型、错误映射并分别在双端跑测。

- expo-project-structure：分离界面、数据与平台模块，检查原生目录是生成物还是人工维护。

- swiftui-expert-skill：按部署版本选择 SwiftUI API，明确状态归属，异步 UI 更新回主线程。

- react-native-best-practices：定位渲染、主线程和列表瓶颈，使用同设备同构建模式比较。

- deveco-cli：先确认 CLT、SDK、工程入口和设备，构建、运行、签名拆开授权。
