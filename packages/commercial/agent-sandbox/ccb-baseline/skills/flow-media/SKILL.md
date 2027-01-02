---
name: flow-media
description: 平台 Google Flow 生图、生视频与积分估价，查实际分段费率。 Generate Google Flow images (Nano Banana 3 / Nano Banana Pro / Imagen 4) and videos (Gemini Omni 1.2 Flash 3-15s, Veo 3.1 Lite 4/6/8s) through the platform `oc-flow` CLI — text-to-image, image editing, text-to-video, first/end-frame image-to-video, and multi-reference video. Use when the user asks for Google Flow, Nano Banana, Omni 1.2 Flash, Veo Lite, first+end-frame video, or controllable-duration Flow clips.
priority: 5
tags: [reference-for:media-studio]
---

# Google Flow media (从简平台技能)

Use this skill whenever the user wants a **Google Flow** image or video (`nano3` / `nano-pro` / `imagen4` / `omni-1.2-flash` / `veo-lite`), controllable-duration video (3–15 s), first-frame + end-frame interpolation, or multi-reference video.

Always call the platform CLI `oc-flow`. Container identity, credits billing, queueing, SHA-256 verification, and file delivery are handled by the platform gateway.

## Pricing & billing (平台计费口径)

先查平台 `oc-flow status --json` 的 `pricing` 和 `models`，核对本项目倍率、图片单价、基础段与超额段。下列是默认示例，不覆盖实际报价或当前配置；缺价不猜，不混用个人订阅。

- **换算规则**：**1 Google Flow credit = 10 平台积分**。
- **生图（Nano Banana 3 / Pro / Nano 2 / Imagen 4）**：固定 **10 积分/张**（上游消耗 0 Flow credit）。
- **生视频**：按上游 quoted_credits × 10 结算，若缺失则按准入估算结算，**仅成功扣费，失败/取消不扣费**：
  - **Omni 1.2 Flash（`omni-1.2-flash`，默认）**：前 10 秒每秒 3 Flow 点，超出部分每秒 6 Flow 点。默认倍率下，5 秒预估 150 积分，10 秒 300，11 秒 360，15 秒 600。
  - **Veo 3.1 Lite（`veo-lite`）**：按条计费，标准上限 10 Flow credits = **100 积分/条**（若上游报价为 5 Flow credits 则为 50 积分/条；仅 4/6/8 秒，默认 6 秒）。
- 单条视频默认安全上限 60 Flow credits（600 积分）。提交前先评估积分成本，不要批量连发。

## When to use

| User intent | Command |
|---|---|
| Check whether Flow & bridge are online and view models/pricing | `oc-flow status` |
| Text-to-image (Nano Banana 3 default, 10 credits) | `oc-flow image "<prompt>" --aspect 16:9` |
| High-detail image / image editing (`i2i`) | `oc-flow image "<edit instructions>" --model nano-pro --image source.png` |
| Decompose an image into RGBA transparent layers (Nano Banana 3, 10 credits) | `oc-flow layers source.png [--prompt "Split into background, subject"] [--out-dir DIR]` |
| Generate / export structured layered SVG + companion RGBA PNGs (Nano Banana 3, 10 credits) | `oc-flow svg "<prompt>" [--image base.png] [--ref ref.png] [--aspect 3:4] [--embed\|--no-embed]` |
| Text-to-video, controllable duration 3–15 s (`omni-1.2-flash`, tiered after 10 s) | `oc-flow video "<shot>" --duration 5 --aspect 16:9` |
| First-frame image-to-video (`i2v`) | `oc-flow video "<motion>" --image start.png --duration 5` |
| First + last frame interpolation (`i2v`) | `oc-flow video "<transition>" --image start.png --end-frame end.png --duration 5` |
| Character / style / object reference video (`r2v`) | `oc-flow video "<new scene>" --ref hero.png --ref style.png --duration 5` |
| Veo 3.1 Lite clip (4/6/8 s, <= 100 credits) | `oc-flow video "<shot>" --model veo-lite --duration 6 --aspect 16:9` |
| Download an earlier job by ID (e.g. after `FLOW_TIMEOUT`) | `oc-flow fetch fj_<uuid>` |

## Models & limits

| Kind | `--model` | Duration (`--duration`) | Aspect (`--aspect`) | Max source images | Pricing |
|---|---|---|---|---|---|
| `image` | `nano3` (default), `nano-pro`, `nano2`, `imagen4` | N/A | `16:9` (default), `9:16`, `1:1`, `4:3`, `3:4` | 7 (`--image` / `--ref`) | 10 积分/张 |
| `video` | `omni-1.2-flash` (default) | 3–15 s (default 5 s) | `16:9` (default), `9:16` | 7 (`--image`, `--end-frame`, `--ref`) | 前 10 秒 30 积分/秒，其后每多 1 秒加 60 积分 |
| `video` | `veo-lite` | 4/6/8 s only (default 6 s) | `16:9` (default), `9:16` | 3 (`--image`, `--end-frame`, `--ref`) | <= 100 积分/条 |

Source image constraints:
- Formats: PNG, JPEG, or WebP, each **<= 10 MiB**.
- Modes are inferred automatically when `--mode` is omitted:
  - `image`: no images -> `t2i`; with `--image` / `--ref` -> `i2i`.
  - `video`: no images -> `t2v`; single `--image` (with optional `--end-frame`) -> `i2v`; any `--ref` or >2 sources -> `r2v`.
- Prompt length: up to 4,000 characters.

## Commands & output convention

Finished files are saved under `/home/agent/.openclaude/generated/flow-<id>-<n>.<ext>` and printed as one absolute path per line on stdout. Include the bare absolute path in your reply to the user (do **not** use Markdown `![]()` syntax).

```bash
# Check availability
oc-flow status

# Image (16:9 default, 10 credits)
oc-flow image "晨雾中的山间木屋，温暖灯光，胶片质感" --model nano3 --aspect 16:9

# Image edit / reference
oc-flow image "把背景换成雪夜，保留人物和服装不变" --image portrait.png --aspect 9:16

# Text-to-video (5s Omni 1.2 Flash = 150 credits)
oc-flow video "A red fox trotting across fresh snow at sunrise, low tracking shot, golden rim light, crisp paw prints" --duration 5 --aspect 16:9

# First + end frame transition
oc-flow video "Smooth camera dolly forward as the flower blooms open" --image closed.png --end-frame bloomed.png --duration 5 --aspect 16:9

# Multi-reference video (r2v)
oc-flow video "The character walks into the sunlit cafe and smiles at the camera" --ref character.png --ref cafe.png --duration 6 --aspect 16:9

# Fetch an earlier job (add --wait to keep waiting if still running)
oc-flow fetch fj_01234567-89ab-cdef-0123-456789abcdef
```

Runtime notices on stderr:
- While waiting for a worker slot: `# Flow queue: position N of M` (inform the user).
- On success: `# charged: N credits (Flow: M)` (actual platform credits debited and Flow credits consumed).
- Pass `--json` if you need structured output (`job_id`, `files`, `charged_credits`, `flow_credits`, `flow_media_ids`).

## Errors

Failures print one JSON line on stderr (`{"ok":false,"code":"FLOW_...","message":"...","retryable":...}`) and exit 1. Report the real `code` and message to the user:

| Code | What to do |
|---|---|
| `FLOW_NOT_ENABLED` | Google Flow is not enabled for this account. Inform the user honestly; do not retry. |
| `FLOW_BRIDGE_OFFLINE` | No Flow bridge worker is online right now. Inform the user; suggest retrying later or using another enabled media tool after telling them. |
| `FLOW_INSUFFICIENT_CREDITS` | Insufficient platform credits. Tell the user the current estimate from `oc-flow status --json` (apply the Omni tier only to seconds beyond its threshold) and do not switch providers silently. |
| `FLOW_BUSY` / `FLOW_QUOTA_HOURLY` / `FLOW_QUOTA_DAILY` | Queue full or per-user rate/quota limit reached. Do not spray retries; inform the user. |
| `FLOW_QUOTE_EXCEEDS_CAP` | Requested video exceeds the single-job Flow credit cap. Report the cap; if a job was accepted, check it before proposing a new paid request. |
| `FLOW_TIMEOUT` / `FLOW_PENDING` | The job may still finish on the server. Use `oc-flow fetch <job_id>` (or `--wait`) instead of submitting a duplicate job. |
| `FLOW_INVALID_INPUT` / `FLOW_INVALID_REQUEST` | Fix model, aspect (`16:9`/`9:16` for video), duration, or source image format/size/count before retrying. |
| `FLOW_BRIDGE_LOST` / `FLOW_FAILED` | Worker disconnected or upstream rejected the job. Do not resubmit an accepted job automatically. Use fetch and report the failure; a new paid generation needs confirmation. |

Never claim media was generated unless `oc-flow` exited 0 and printed the absolute file path(s) in `/home/agent/.openclaude/generated/`.

## 工具调用纪律（禁直连）

- **只用 `oc-flow`**（及本 skill 列出的子命令与参数）。鉴权、扣费、队列、校验与文件落盘均由平台网关封装。
- **严禁直连** Google Flow 上游服务（如 `labs.google`、`aisandbox-pa.googleapis.com`）、任何 bridge URL / 隧道域名 / 本地端口，**严禁**调用 `gflow-cli` 或自己拼 `curl` / `wget` / Python HTTP 请求直接访问平台网关内部或桥接接口。
- **严禁**读取、搜索或打印任何 Flow bridge token（`fbr_*`）、cookie、`.env` 或凭据文件。
- 命令失败时按上表处理或如实告知用户，**绝不**绕过 `oc-flow` 直连兜底。
