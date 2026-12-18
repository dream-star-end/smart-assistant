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
export const poolStates = { passed: "通过", failed: "失败", blocked: "阻塞" } as const;
const kinds = {
  web: "Web 浏览器", "android-avd": "Android AVD",
  "android-device": "Android 专属设备", "harmony-device": "鸿蒙专属设备",
} as const;

export function poolBrief(ids: PoolTarget[], parallel: 1 | 2, goal: string, requireKvm = true) {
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
const kvmStages = ["preflight", "kvm_api", "adb_server", "avd_boot", "kvm_active", "install", "launch", "foreground", "capture"];

function hasKvmRun(checks: Map<string, boolean>, success: boolean) {
  const stages = [...checks.keys()];
  if (stages.pop() !== "cleanup" || !checks.has(success ? "foreground" : "install")) return false;
  return stages.every((id, index) => id === kvmStages[index]
    && (checks.get(id) || index === stages.length - 1));
}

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
  return {
    slot: row.slot, kind: kinds[row.kind as keyof typeof kinds], state: status, clean: row.clean,
    kvmActive: row.kind === "android-avd" && hasKvmRun(checks, status === "passed"),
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
  const rows = data.results.map(result);
  ensure(new Set(rows.map(row => row.slot)).size === rows.length);
  const counts = { passed: 0, failed: 0, blocked: 0 };
  for (const row of rows) counts[row.state]++;
  ensure(status === (counts.failed ? "failed" : counts.blocked ? "blocked" : "passed"));
  return { state: status, counts, parallel, elapsedMs: integer(data.elapsedMs), rows,
    uncertain: rows.filter(row => !row.clean).length };
}
export type PoolReport = ReturnType<typeof readCloudPoolReport>;
