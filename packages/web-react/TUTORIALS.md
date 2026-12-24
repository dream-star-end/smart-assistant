# v5 教程与产品同步契约

教程不是一套独立手册，而是产品能力注册表的一个投影。以下规则由 CI 强制执行。

## 单一权威

- `src/lib/productCapabilities.ts`：一等用户能力、稳定 ID、标题、分类、真实目的地和权限要求。
- `src/lib/tutorialCatalog.ts`：与能力 ID 一一对应的正文、步骤、注意事项、媒体和关联教程。
- `data-product-feature={PRODUCT_CAPABILITIES.<key>.id}`：真实可操作入口或对应功能内容。
- `data-product-entry-scope`：顶层入口区域。范围内新增的原生交互或 `Button` / `IconButton` /
  `Switch` / `DropdownMenuItem` / `DropdownMenuSubTrigger` 必须标注 `data-product-feature`；
  纯关闭、退出等非能力控件标 `data-product-control`。`asChild` 时属性要写在菜单项本身，不能只写在子节点。
- `tutorial-sync.json`：经人工确认后的语义快照；`tutorial-sync-history.jsonl`：带序号与前向哈希链的
  追加式接受审计；`tutorial-sync-history-head.json`：当前历史的条数与字节/头记录锚点。CI 会同时
  校验内部哈希链、历史锚点、最后一项对应当前快照，以及当前文件必须以 PR/推送前的 Git 基线历史
  为完整字节前缀；删除、截断、改写或错序都会失败。

稳定 ID 会进入分享 URL 和 localStorage。发布后只改标题，不改 ID；能力下线时必须同时删除
注册表、教程、入口标记与关联引用，并在接受快照时逐项显式确认：

```bash
npm run tutorials:accept -- --retire <稳定-id> --note "说明下线原因与替代入口"
```

多个能力下线时重复传入 `--retire <稳定-id>`。普通 `accept` 不能静默删除能力，`--source-only`
也不能接受能力新增、下线，或标题、分类、别名、CTA、权限等注册表语义变化。

## 日常修改流程

1. 改功能入口/功能内容时，使用既有能力 ID；新增一等能力先登记 `PRODUCT_CAPABILITIES`。
2. 同步更新对应教程正文或媒体，并提高 `contentVersion` 或媒体 `version`。
3. 运行测试和只读门禁：

   ```bash
   npm run check:tutorials
   npm run test:web-react
   ```

4. 人工在真实界面核对后接受新快照（CI 永不自动改写）：

   ```bash
   npm run tutorials:accept -- --note "说明功能变化与教程如何对应"
   ```

5. 若只是同一入口内部的等价 JSX 重构、入口身份（文件/组件/asChild/条件包裹）未变、
   用户行为完全未变，可显式接受源变化，且必须列出每一个 sourceHash 变化的能力 ID：

   ```bash
   npm run tutorials:accept -- --source-only --ids chat-basics,files-media --note "说明为何用户行为与教程均未变化"
   ```

   `--source-only` 不能接受入口身份变化、能力增删、案例变化或注册表语义变化。
   新增、挪走、改组件类型或改条件包裹的入口，必须普通 `tutorials:accept` 并同步教程正文/媒体。
   该模式仍会写入 JSONL 审计记录，不应被用来绕过真实教程更新。

## 媒体更新

`npm run tutorials:media` 会先构建正常的 production `index.html → main.tsx → App`，再由无痕
Chromium 自动操作真实 v5 界面，为 26 个稳定能力 ID 各生成一组独立 WebP + VP8 WebM（配套 MP4 优先播放、WebM 兜底）。禁止
`page.setContent`、替换 React root、隐藏产品 DOM，仓库也不保留教程专用伪 UI/构建入口。

录制使用全新的浏览器上下文，不读取真实账号、Cookie、浏览器 profile、环境密钥或生产数据。
只有 HTTP、WebSocket、麦克风等浏览器能力边界可使用显式脱敏 fixture；静态文件之外的未知本地
请求失败，所有外网请求均被阻断并执行自检。产品区先按 `960×500` 截取，独立合成 `40 px`
说明栏为 `960×540` 成片，感知哈希只计算产品区，避免说明文字掩盖重复画面。
共享的“工作区已就绪”只保留在来源证明中，成片从每章自己的首个操作画面开始，不占用视频时长。

生成器同时写入 `tutorial-capture-provenance.json`，记录受控 Chromium / Playwright / ffmpeg /
字体版本及哈希、每章阶段感知哈希、真实 selector 动作轨迹、命中的能力祖先、结果断言与媒体哈希。
首次建立或工具链变化时，人工核对后显式运行：

```bash
npm run tutorials:media -- --accept-toolchain
```

生成后：

1. 人工播放并核对相关截图/视频；
2. 提高 `TUTORIAL_MEDIA.<key>.version`；
3. 运行 `npm run check:tutorials`；
4. 用普通 `tutorials:accept` 接受。

门禁会核验 26 个能力与 26 组媒体严格一一对应（另覆盖 12 个场景案例）、本地路径、WebP/WebM 文件头、VP8、
`960×540`、`2–12 s` 时长、单组和总大小预算、媒体字节不重复、产品区感知哈希不过近、阶段/
动作轨迹不重复、provenance 与文件哈希一致、真实 App 入口和网络边界声明，以及能力注册表
（标题、分类、别名、CTA、权限）、正文、真实入口与媒体哈希及版本同步。线上教程视频不自动播放，
失败时回退到同章 WebP 海报，并尊重浏览器的减少动态效果设置。

## CI

- `check:v5` 首步运行 `check:tutorials`。
- GitHub Actions 既有必需检查 `web-react` 同样先运行该只读门禁，再跑 Vitest。
- 门禁发现新入口未登记、注册表/教程/目标集合不一致、语义快照漂移或媒体不合规时直接失败。
