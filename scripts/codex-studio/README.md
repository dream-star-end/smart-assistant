# 个人版 Codex：设计与分析

只在本人个人版用户容器内、明确选择后安装。不是全局 Marketplace 代理，不使用宿主 OAuth，不涉及商业版开关。使用 [openai/plugins 固定提交](https://github.com/openai/plugins/tree/e9ae26d8afef9899c8e7cf6b3d50b1755d337cf3/plugins) 的本机副本；先确认适用的使用条款，仓库和平台发行版不分发上游包。**不要**把上游包放进插件缓存或直接加载全部服务。

- 注册到本地 Codex 的是本仓库四个简短入口。Product Design 0.1.52、Creative Production 0.1.25 和 Data Analytics 0.2.8 的工作流按需读取，不把全部指引塞入每轮上下文。矢量与三维设计为从简本地工作流；[官方 SVG & 3D](https://learn.chatgpt.com/guides/svg-3d-design) 走独立的只读目录查询，不代装。
- 个人版网页单人主对话、云端 Codex 官方账号：直接描述任务，如「分析表格，制作销售看板」。也可在「+ → 使用插件」指定本轮优先使用的已启用入口。附件本身不会挂载创意技能；停用、未安装、校验不通过或目录不可用时不自动加载。
- 仅按需启动两个核过整包摘要的 stdio 服务；无账号联动、无常驻进程、不挂载外部网页。画板用官方状态、从简交付，不支持原生桌面挂件。图片入板会保存副本，只接受用户授权的 generated 直系普通文件，PNG/JPEG、单链接、≤8 MiB。图表和表格要求内联数据和真实来源 SQL，不执行 SQL。Node 22 的文件权限约束不是网络沙箱；只运行核准的版本，不接受任意服务、资源或脚本。
- 入口停用/卸载只影响后续发现，和标准 Codex CLI 一致，不是命令执行权限控制。状态在本人 `~/.openclaude/codex-studio/state`，卸载不删除画板。不要跨用户复制。
- 无新音频上行：客户端支持 localAudio 并不证明订阅中继和推理端可用。现有纯音频走原路径。

## 准备和核验

在本目录操作，须为用户本人的 Codex CLI（验证版本 0.180.0）、Python 3 和 /usr/local/bin/node 22。先在临时 HOME 验证，再按本人授权安装。prepare 只写首次准备的私有目录；已有目录或校验失败时拒绝覆盖。拉取只针对公开插件仓库，不带凭据。归档自行保管，不提交。

```sh
set -eu
pin=e9ae26d8afef9899c8e7cf6b3d50b1755d337cf3
curl -fLsS --max-time 150 --max-filesize 67108864 "https://codeload.github.com/openai/plugins/tar.gz/$pin" -o "$archive"
python3 -I studio.py prepare "$archive"
root="$HOME/.openclaude/codex-studio"
python3 -I "$root/studio.py" check
python3 -B test_studio.py
python3 -B test_bridge.py --upstream "$root/upstream"
codex plugin marketplace add "$root/market" --json
# 单独选择要启用的包；勿覆盖已有的同名安装。
codex plugin add product-design@clarvy-studio --json
codex plugin list -m clarvy-studio --json
```

`archive` 为调用方指定的本地归档路径。其他选择：creative-production、data-analytics、clarvy-svg-3d。每次写后核对 plugin/list 和 skills/list。新会话生效。可在个人版插件页逐项停用和移除；CLI 用 `codex plugin remove <name>@clarvy-studio`。移除所有入口后才能移除本地市场，保留用户数据。若有执行结果不确定，查状态而非重做写操作。

## 变更流程

对来自官方公开仓库的 .agents/plugins/marketplace.json 运行 `python3 -I studio.py compare 文件`，仅输出候选名和移除项，不发起网络请求。审核来源、许可证、依赖、工具和所需权限后再改提交号、摘要与版本；入口变更同时更新网关固定摘要和回归，绝不跟随 main 自动执行。原 openai-curated 不被覆盖。商店准入还要求固定目录和 CLI 同源读回；纯技能入口不能夹带 hooks、独立服务或 Apps。
