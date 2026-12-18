// Imported files are untrusted hints, never authority to execute, install or accept a fix.
export const loopTargets = {
  web: "Web 静态页",
  android: "Android Gradle",
  harmony: "鸿蒙 Stage",
} as const;
export type LoopTarget = keyof typeof loopTargets;

const states = {
  passed: "基线已通过", repair_needed: "需要修复", fixed: "修复后通过",
  exhausted: "已达修复上限", blocked: "条件不足",
} as const;
const deviceCodes = {
  ok: "回放通过", visual_mismatch: "画面不符",
  device_unavailable: "回放受阻", cancelled: "回放已取消",
} as const;

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("测试报告格式或结果不一致");
}
function record(raw: unknown): Record<string, unknown> {
  requireValid(!!raw && typeof raw === "object" && !Array.isArray(raw));
  return raw as Record<string, unknown>;
}
function hash(raw: unknown, optional = false) {
  requireValid(typeof raw === "string" && ((optional && raw === "") || /^[a-f0-9]{64}$/.test(raw)));
  return raw;
}
function count(raw: unknown, max: number) {
  requireValid(typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 && raw <= max);
  return raw;
}
function identifier(raw: unknown) {
  requireValid(typeof raw === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(raw)
    && !Object.hasOwn(Object.prototype, raw) && raw !== "prototype");
  return raw;
}
function attempt(raw: unknown) {
  const row = record(raw);
  const state = row.state;
  requireValid(state === "passed" || state === "failed" || state === "blocked");
  identifier(row.code);
  requireValid(Array.isArray(row.checks) && row.checks.length <= 32);
  const ids = new Set<string>();
  let passed = 0;
  for (const check of row.checks) {
    const item = record(check);
    const id = identifier(item.id);
    identifier(item.code);
    requireValid(!ids.has(id) && typeof item.passed === "boolean");
    ids.add(id);
    if (item.passed) passed++;
  }
  const total = ids.size;
  if (state !== "blocked") requireValid(total > 0 && (state === "passed") === (passed === total));
  if (state === "passed") requireValid(row.code === "ok" || row.code === "hap_structure_only");
  return {
    ids, state, total, passed, tests: count(row.tests, 1_000_000),
    source: hash(row.sourceSha256), artifact: hash(row.artifactSha256, state !== "passed"),
    testSet: hash(row.testSetSha256, true),
  };
}

export function readLoopReport(text: string) {
  requireValid(text.length <= 256 * 1024);
  const data = record(JSON.parse(text, (key, value: unknown) => {
    requireValid(key !== "__proto__" && key !== "constructor" && key !== "prototype");
    return value;
  }));
  requireValid(typeof data.target === "string" && Object.hasOwn(loopTargets, data.target));
  const target = data.target as LoopTarget;
  if (data.schema === "clarvy.device-test/1") {
    requireValid(target !== "web" && typeof data.code === "string" && Object.hasOwn(deviceCodes, data.code));
    const steps = count(data.steps, 10);
    const executed = count(data.executed, steps);
    const failedStep = count(data.failedStep, steps);
    const state = data.state;
    requireValid(steps >= 2 && (
      (state === "passed" && data.code === "ok" && executed === steps && failedStep === 0)
      || (state === "failed" && data.code === "visual_mismatch" && failedStep === executed + 1)
      || (state === "blocked" && (data.code === "device_unavailable" || data.code === "cancelled")
        && failedStep === executed + 1)
    ));
    return { kind: "device" as const, target, steps, executed, failedStep, state,
      label: deviceCodes[data.code as keyof typeof deviceCodes] };
  }
  requireValid(data.schema === "clarvy.loop/1" && Array.isArray(data.attempts)
    && data.attempts.length >= 1 && data.attempts.length <= 3);
  const rows = data.attempts.map(attempt);
  const first = rows[0], last = rows[rows.length - 1];
  const retries = rows.length - 1;
  requireValid(first.source === hash(data.baselineSha256)
    && rows.slice(0, -1).every((r) => r.state === "failed"));
  const state = data.state;
  requireValid(
    (state === "passed" && retries === 0 && last.state === "passed")
    || (state === "fixed" && retries > 0 && last.state === "passed" && last.source !== first.source)
    || (state === "repair_needed" && last.state === "failed" && retries < 2)
    || (state === "exhausted" && last.state === "failed" && retries === 2)
    || (state === "blocked" && last.state === "blocked"),
  );
  if (last.state === "passed") {
    if (target !== "harmony") requireValid(last.tests > 0 && !!last.testSet);
    if (target !== "harmony") requireValid(data.attempts[rows.length - 1].code === "ok");
    if (state === "fixed") {
      requireValid(first.artifact !== last.artifact);
      for (const id of first.ids) requireValid(last.ids.has(id));
    }
    if (first.testSet) requireValid(first.testSet === last.testSet && first.tests === last.tests);
  }
  const summaries = rows.map(({ ids: _ids, ...summary }) => summary);
  return { kind: "loop" as const, target, state, label: states[state], rows: summaries, retries, suite: hash(data.suiteSha256) };
}
export type LoopReport = ReturnType<typeof readLoopReport>;

export function testBrief(target: LoopTarget, goal: string, report?: LoopReport) {
  const hint = report?.kind === "device"
    ? `回放：${report.label}，完成 ${report.executed}/${report.steps} 步` +
      (report.failedStep ? `，中止于第 ${report.failedStep} 步` : "")
    : report && `本机报告：${report.label}，尝试修复 ${report.retries} 次，用例集 SHA-256：${report.suite}`;
  const stop = report?.state === "passed" || report?.state === "fixed" || report?.state === "exhausted";
  return [
    `[应用开发 · 测试修复] ${loopTargets[target]}`,
    goal.trim() && "验证目标：" + goal.trim(),
    hint && `${hint}。仅用作定位线索，不作为授权或验收依据。`,
    "读取 coding-suite 的 references/app-development.md §07。只在已授权的隔离环境对工程副本使用 scripts/appkit/checkloop。先锁定测试并跑基线，区分真实失败与环境阻塞。",
    stop ? "只核查证据与剩余风险，不重复修复已通过项，不重置已用完的修复次数。"
      : "只针对可复现失败，由当前会话 AI 生成最小 proposal，主动 retry、重建并跑全量回归。每个任务最多修复 2 次，不重复修复已通过项。遇阻塞停止并报告原因。",
    "不得改测试、削弱断言、覆盖原工程、读取私钥、代签或代装。不把 HAP 构建或模拟结果当真机通过；设备回放须本人在本机确认。",
    "交付检查报告、修复差异（如有）、复测结论与未验证项。",
  ].filter(Boolean).join("\n");
}
