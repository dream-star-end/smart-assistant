# 从简 Clarvy Android 原生客户端（`com.clarvy.android`）

面向从简（Clarvy）V5 平台的纯原生 Android 客户端（Java 8 + Android Platform API 24–35，零第三方依赖），采用「单对话主画布 + 左滑抽屉 + 全屏二级页」极简消费级架构，支持平台离线构建器一键编译并验签生成测试 APK。

## 目录结构

```text
apps/android/
├── AndroidManifest.xml                  # com.clarvy.android，minSdk 24 / targetSdk 35，Edge-to-Edge & uiMode
├── res/                                 # 品牌矢量图标、28 枚原生矢量图标、主题样式与中文文案
└── src/com/clarvy/android/
    ├── MainActivity.java                # 单主画布、3 元素顶栏、左边缘双向抽屉与全屏二级页编排
    ├── model/                           # Models（全量业务模型）与 HumanCopy（消费级中文文案层）
    ├── storage/ClarvyStore.java         # AndroidKeyStore AES-256-GCM 凭据加密与异步分文件消息缓存
    ├── net/                             # ClarvyApiClient / ClarvyWebSocket (RFC 6455 + TLS校验) / ChatStreamController / MarkdownParser / AuthImageLoader
    └── ui/                              # ThemePalette / LoginView / DrawerController / ChatScreen / TasksScreen / WorkbenchScreen / SettingsScreen
```

## 核心体验与能力

- **极简单主画布**：主屏 100% 留给对话；顶栏仅保留左抽屉、会话标题/模型切换唯一入口与新建对话；输入区仅保留 `+`（相册图片 / 选择文件）、多行输入框、「深度思考」单开关与发送/停止。
- **实时与富交互**：纯 Java RFC 6455 WebSocket（含 TLS 主机名校验与握手超时、前后台与切网秒级探活、在飞水合与 50ms 节流合帧原地更新），支持 Markdown 表格/分割线/有序列表/代码块一键复制、原生交互卡片、图片缩略图与全屏大图预览、工具步骤柔和收敛、复制全文/重新生成/失败重发。
- **清晰二级页**：左滑抽屉直达「待确认与提醒」（待你确认 + 自然日期/时间日程提醒）、「探索」（媒体工坊、专家与技能、网页版从简，含免登桥接与同源安全拦截）、「设置」（账号剩余额度、外观、触感、清理缓存、关于与隐藏开发者彩蛋）。

## 离线构建与验签

> 本目录保持纯 Java 工程结构（根目录不放置 `settings.gradle`），直接兼容平台离线构建器：

```bash
K="$(readlink -f /run/oc/platform/appkit-skills/current)/coding-suite/scripts/appkit"
OC_USER_ID=3 python3 -I -B "$K/native_preview.py" --platform android --root "$(pwd)/apps/android"
```

离线构建产物使用一次性测试证书完成 v2/v3 签名，仅供隔离模拟器与开发测试；正式发布请使用自有发布密钥签名。
