// No report-supplied text, slot, selector or command may enter the generated task.
export const poolTargets = [
  { id: "phone", label: "Web 手机", detail: "390×844" },
  { id: "tablet", label: "Web 平板", detail: "820×1180" },
  { id: "desktop", label: "Web 桌面", detail: "1440×900" },
  { id: "android-avd", label: "Android AVD", detail: "专属模拟器" },
  { id: "android-device", label: "Android 专属设备", detail: "前台只读" },
  { id: "harmony-device", label: "鸿蒙专属设备", detail: "前台只读" },
] as const;
export type PoolTarget = typeof poolTargets[number]["id"];
export type PoolMode = "batch" | "watch" | "manual" | "ai" | "explore";
export const poolStates = { passed: "通过", failed: "失败", blocked: "阻塞" } as const;
const kinds = {
  web: "Web 浏览器", "android-avd": "Android AVD",
  "android-device": "Android 专属设备", "harmony-device": "鸿蒙专属设备",
} as const;

export function poolBrief(ids: PoolTarget[], parallel: 1 | 2, goal: string, requireKvm = true, mode: PoolMode = "batch", fast = false, rtc = false, visual = false) {
  const live = mode !== "batch";
  if (live && (ids.length !== 1 || ids[0] !== "android-avd" || parallel !== 1 || !requireKvm)) {
    throw Error("实时串流需要独占一个 KVM 模拟器");
  }
  if (rtc && !live || visual && (ids.length !== 1 || ids[0] !== "android-avd" || !requireKvm || parallel !== 1)) {
    throw Error("请指定独占的 KVM 模拟器");
  }
  const selected = poolTargets.filter(t => ids.includes(t.id)).map(t => t.label + "（" + t.detail + "）");
  return [
    "[应用开发 · 云端设备池] " + selected.join("、") + "，并发上限 " + parallel + "。",
    goal.trim() && "验证目标：" + goal.trim(),
    "读取 coding-suite 的 references/app-development.md §08，使用 scripts/appkit/device_pool。先核对已授权的自有隔离节点、资源和用例。没有相应能力时报告阻塞，不擅自替代。",
    "Web 只做浏览器视口模拟，不当作原生或真机结果。Android AVD 只能用开发者指定的专属模板，须事先获准安装并核实 APK 签名、SHA-256 摘要和包名。专属真机只读核验指定应用前台，不启动、安装或操控。",
    ids.includes("android-avd") && (requireKvm
      ? "Android AVD 强制 KVM：仅选 accel=kvm 的槽，run 加 --require-kvm；无法验证实际加速就报告阻塞，禁止回退到软件模拟。"
      : "Android AVD 可按节点已有配置运行，不要求硬件加速。没有运行证据时不得声称使用 KVM。"),
    ids.includes("android-avd") && "不得给日常会话容器提权或透传设备，不修改宿主权限。",
    live && "仅在我授权查看画面后，使用 device_pool run --require-kvm --live-dir 指定本次私有目录。独立运行 preview 子命令，仅监听回环，走从简内置预览；禁止公开调试端口或转发 ADB。不得擅自留存画面。",
    rtc && "查看器使用 preview --webrtc，显式切至 WebRTC 只读视频，分别报告浏览器解码帧率和实际显示帧率，内容停滞或静态保活不算动态帧。禁止外部 STUN/TURN 或发布端口；不可达则明确显示退回原图，不把回退当作 WebRTC 成功。",
    visual && "AI 视觉回归：先获取本地批准的基准图和区域、阈值、安装与采集授权。使用 checkloop/visual.py 冻结副本和基准，device_pool run --capture 在同一规格独立冷启动两次。用原始 PNG 而非视频帧比较。复现后先诊断，修复获准才在副本生成候选，重编译、验签后双次复验；不修改原工程、不放宽阈值。",
    rtc && fast && "分别报告节点近 3 秒从 SDK 帧入队到前台核验通过、到发送端取图的平均耗时。两项起点相同，不可相加，不代表端到端延迟；无样本时标注暂无数据。",
    rtc && !fast && "已选择低负载模式，不启用 SDK 高帧率取帧。",
    live && fast && "仅在支持 SDK 取帧的授权隔离节点加 --sdk-stream --stream-fps 24。报告真实动态帧率、重复帧及阻塞，不以目标帧率冒充实测。",
    mode === "explore" && "AI 自主探索：根据目标生成绑定 APK 的 clarvy.explore/1 范围，明确按钮白名单、目标、失败标志与步数上限。先展示范围和计划摘要，获准后传 --explore --plan 与 --plan-digest，由本人在串流页启动一次。按当前控件树动态选路，禁止手动接管、敏感操作和自行扩大范围。分别报告覆盖、未达目标和阻塞。",
    mode === "watch" && "实时只看：不授予操作权限，禁止触控或执行计划。",
    mode === "manual" && "手动触控：单独确认授权后才加 --allow-control，由我在串流页接管；不执行 AI 计划。",
    mode === "ai" && "AI 操作：由本次会话 AI 生成绑定目标 APK 的有限步骤和最终断言，先让我核对动作与 SHA-256 摘要。仅获准后使用 --plan 与 --plan-digest；由我在串流页点击执行一次。不开放手动触控，不得自行改计划或重放。",
    live && "画面和操作权限不代表签名或安装授权。分别报告首帧、AI 断言（如有）、会话结束与设备释放情况。",
    "禁止开放公网、购买资源、上传源码或产物、安装 SDK 或操作未授权设备。遵守容量和租约，清理不明须隔离。交付脱敏批次 JSON，分别报告通过、失败、阻塞和租约清理结果。",
  ].filter(Boolean).join("\n");
}

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error("批次报告格式错误");
}
function object(value: unknown) {
  ensure(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function integer(value: unknown) {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}
function state(value: unknown): keyof typeof poolStates {
  ensure(value === "passed" || value === "failed" || value === "blocked");
  return value;
}

// Capability alone is not execution. Only count the worker's ordered, successful
// checks through the running VM; a later app failure does not undo that evidence.
const kvmStages = ["preflight", "kvm_api", "adb_server", "avd_boot", "kvm_active", "install", "launch", "foreground"];
const liveStages = ["stream", "autopilot", "exploration", "interaction"];

function hasKvmRun(checks: Map<string, boolean>, success: boolean) {
  const stages = [...checks.keys()];
  if (stages.pop() !== "cleanup" || !checks.has(success ? "foreground" : "install")) return false;
  const expected = [...kvmStages, ...["capture", ...liveStages].filter(id => checks.has(id))];
  return stages.every((id, index) => id === expected[index]
    && (checks.get(id) || index === stages.length - 1));
}

// Reports are untrusted. A cleanup hint can explain a failed check, not
// create one, establish device ownership, or influence a future task.
const cleanupLabels = {
  adb_command: "ADB 命令进程",
  adb_server_exit: "专用 ADB 服务",
  avd_exit: "模拟器进程",
  private_listeners: "私有监听端口",
  focus_process: "前台核验进程",
  sdk_reader: "SDK 取帧进程",
  stream_reader: "串流取帧进程",
  scratch: "临时工作目录",
} as const;

function result(value: unknown) {
  const row = object(value);
  const status = state(row.state);
  ensure(typeof row.slot === "string" && /^[a-z0-9_-]{1,32}$/.test(row.slot));
  ensure(typeof row.kind === "string" && Object.hasOwn(kinds, row.kind));
  ensure(typeof row.code === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(row.code));
  ensure(typeof row.clean === "boolean" && Array.isArray(row.checks) && row.checks.length <= 128);
  const checks = new Map<string, boolean>();
  let passed = 0;
  for (const raw of row.checks) {
    const item = object(raw);
    ensure(typeof item.id === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(item.id)
      && !checks.has(item.id) && typeof item.passed === "boolean");
    checks.set(item.id, item.passed);
    if (item.passed) passed++;
  }
  if (status === "passed") ensure(row.clean && checks.size > 0 && passed === checks.size);
  if (status === "failed") ensure(passed < checks.size);
  const avd = row.kind === "android-avd";
  const cleanupHint = avd && status === "blocked" && row.clean === false && checks.get("cleanup") === false
    && typeof row.cleanupIssue === "string" && Object.hasOwn(cleanupLabels, row.cleanupIssue)
    ? cleanupLabels[row.cleanupIssue as keyof typeof cleanupLabels] : undefined;
  const kvmActive = avd && hasKvmRun(checks, status === "passed");
  // Web suites may name their own cases "stream": never promote those to device evidence.
  const live = avd && liveStages.some(id => checks.has(id));
  if (live) ensure(kvmActive && checks.has("stream"));
  if (avd) ensure(!(checks.has("autopilot") && checks.has("exploration")));
  return {
    slot: row.slot, kind: kinds[row.kind as keyof typeof kinds], state: status, clean: row.clean,
    kvmActive, cleanupHint,
    stream: live ? checks.get("stream") : undefined,
    autopilot: live ? checks.get("autopilot") : undefined,
    explored: live ? checks.get("exploration") : undefined,
    interaction: live ? checks.get("interaction") : undefined,
    elapsedMs: integer(row.elapsedMs), total: checks.size, passed, code: row.code,
  };
}

export function readCloudPoolReport(text: string) {
  ensure(text.length <= 256 * 1024 && new TextEncoder().encode(text).length <= 256 * 1024);
  const data = object(JSON.parse(text, (key, value: unknown) => {
    ensure(key !== "__proto__" && key !== "constructor" && key !== "prototype");
    return value;
  }));
  const status = state(data.state);
  const parallel = integer(data.parallel);
  ensure(data.schema === "clarvy.pool/1" && parallel >= 1 && parallel <= 4
    && Array.isArray(data.results) && data.results.length >= 1 && data.results.length <= 12);
  const rows = data.results.map(result).map(row => {
    if (row.explored === undefined) return { ...row, exploration: undefined };
    const info = object(data.exploration);
    const states = integer(info.states), steps = integer(info.steps), limit = integer(info.limit);
    const reached = integer(info.reached), targets = integer(info.targets);
    ensure(limit >= 1 && limit <= 12 && steps <= limit && states <= steps + 1
      && targets >= 1 && targets <= 8 && reached <= targets && data.results instanceof Array && data.results.length === 1);
    if (row.explored) ensure(states > 0 && steps > 0 && reached === targets);
    return { ...row, exploration: { states, steps, limit, reached, targets } };
  });
  ensure(new Set(rows.map(row => row.slot)).size === rows.length);
  if (rows.some(row => row.stream !== undefined)) ensure(rows.length === 1 && parallel === 1);
  const counts = { passed: 0, failed: 0, blocked: 0 };
  for (const row of rows) counts[row.state]++;
  ensure(status === (counts.failed ? "failed" : counts.blocked ? "blocked" : "passed"));
  return { state: status, counts, parallel, elapsedMs: integer(data.elapsedMs), rows,
    uncertain: rows.filter(row => !row.clean).length };
}
export type PoolReport = ReturnType<typeof readCloudPoolReport>;
