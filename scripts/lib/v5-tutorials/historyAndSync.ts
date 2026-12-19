/**
 * Tutorial snapshot diffing, append-only audit history validation, and
 * `accept` workflow for `scripts/check-v5-tutorials.ts`.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import process from "node:process";
import {
  type CapabilitySnapshot,
  HISTORY_ANCHOR_PATH,
  HISTORY_PATH,
  HISTORY_REPO_PATH,
  MANIFEST_PATH,
  ROOT,
  type TutorialAudit,
  type TutorialCliArgs,
  type TutorialHistoryAnchor,
  type TutorialSnapshot,
  fail,
  sha256,
  stable,
  writeAtomic,
} from "./shared.ts";

export function sourceOnlyPolicyErrors(input: {
  sourceChanged: string[];
  identityChanged: string[];
  ids: string[];
  added: string[];
  retired: string[];
  caseChanged: string[];
  registryChanged: string[];
}): string[] {
  const errors: string[] = [];
  if (input.added.length > 0 || input.retired.length > 0) {
    errors.push("--source-only 不能接受能力新增或下线");
  }
  if (input.caseChanged.length > 0) {
    errors.push("--source-only 不能接受场景案例变化");
  }
  if (input.registryChanged.length > 0) {
    errors.push("--source-only 不能接受能力标题、分类、别名、CTA 或权限变化");
  }
  if (input.identityChanged.length > 0) {
    errors.push(
      `--source-only 不能接受入口身份变化（文件/组件/asChild/条件包裹）：${input.identityChanged.join(", ")}；新增、挪走或改组件类型的入口必须普通 tutorials:accept 并同步教程`,
    );
  }
  if (input.sourceChanged.length === 0) {
    errors.push("--source-only 仅用于存在真实功能源语义变化的情况");
  } else {
    if (input.ids.length === 0) {
      errors.push(
        `--source-only 必须用 --ids 列出每一个 sourceHash 变化的能力 ID：${input.sourceChanged.join(",")}`,
      );
    } else if (new Set(input.ids).size !== input.ids.length) {
      errors.push("--ids 不得重复同一个稳定 ID");
    } else {
      const listed = [...input.ids].sort();
      const actual = [...input.sourceChanged].sort();
      if (stable(listed) !== stable(actual)) {
        errors.push(
          `--source-only --ids 必须与功能源变化完全一致：ids=${listed.join(",")} sourceChanged=${actual.join(",")}`,
        );
      }
    }
  }
  return errors;
}

function snapshotCapabilityIds(
  before: TutorialSnapshot | null,
  after: TutorialSnapshot,
): string[] {
  return [
    ...new Set([
      ...Object.keys(before?.capabilities ?? {}),
      ...Object.keys(after.capabilities),
    ]),
  ].sort();
}

export function changedIds(
  before: TutorialSnapshot | null,
  after: TutorialSnapshot,
  field: keyof CapabilitySnapshot,
): string[] {
  return snapshotCapabilityIds(before, after)
    .filter(
      (id) =>
        before?.capabilities[id]?.[field] !== after.capabilities[id]?.[field],
    )
    .sort();
}

export function changedCapabilityIds(
  before: TutorialSnapshot | null,
  after: TutorialSnapshot,
): string[] {
  return snapshotCapabilityIds(before, after)
    .filter(
      (id) =>
        stable(before?.capabilities[id] ?? null) !==
        stable(after.capabilities[id] ?? null),
    )
    .sort();
}

function snapshotCaseIds(
  before: TutorialSnapshot | null,
  after: TutorialSnapshot,
): string[] {
  return [
    ...new Set([
      ...Object.keys(before?.cases ?? {}),
      ...Object.keys(after.cases),
    ]),
  ].sort();
}

export function changedCaseIds(
  before: TutorialSnapshot | null,
  after: TutorialSnapshot,
): string[] {
  return snapshotCaseIds(before, after)
    .filter(
      (id) =>
        stable(before?.cases?.[id] ?? null) !== stable(after.cases[id] ?? null),
    )
    .sort();
}

export function addedCapabilityIds(
  before: TutorialSnapshot | null,
  after: TutorialSnapshot,
): string[] {
  if (!before) return Object.keys(after.capabilities).sort();
  return Object.keys(after.capabilities)
    .filter((id) => !before.capabilities[id])
    .sort();
}

export function retiredCapabilityIds(
  before: TutorialSnapshot | null,
  after: TutorialSnapshot,
): string[] {
  if (!before) return [];
  return Object.keys(before.capabilities)
    .filter((id) => !after.capabilities[id])
    .sort();
}

function committedHistoryBaseline(): string | null {
  const configured = (process.env.TUTORIAL_HISTORY_BASE_REF ?? "").trim();
  const ref = configured && !/^0+$/.test(configured) ? configured : "HEAD";
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
      cwd: ROOT,
      stdio: "ignore",
    });
  } catch {
    if (configured) fail(`无法读取教程历史基线提交：${configured}`);
    return null;
  }
  try {
    return execFileSync("git", ["show", `${ref}:${HISTORY_REPO_PATH}`], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // 首次引入教程系统时，可信基线提交中尚没有历史文件。
    return null;
  }
}

function historyAnchor(
  raw: string,
  audits: TutorialAudit[],
): TutorialHistoryAnchor {
  const head = audits.at(-1);
  if (!head) fail("tutorial-sync-history.jsonl 不能为空");
  return {
    schema: 1,
    entries: audits.length,
    historySha256: sha256(raw),
    headAuditSha256: sha256(stable(head)),
  };
}

function writeHistoryAnchor(audits: TutorialAudit[]): void {
  const raw = readFileSync(HISTORY_PATH, "utf8");
  const anchor = historyAnchor(raw, audits);
  writeAtomic(
    HISTORY_ANCHOR_PATH,
    `${JSON.stringify(JSON.parse(stable(anchor)), null, 2)}\n`,
  );
}

export function readAndValidateHistory(
  manifest: TutorialSnapshot,
): TutorialAudit[] {
  if (!existsSync(HISTORY_PATH))
    fail("缺少 tutorial-sync-history.jsonl 追加式审计记录");
  const raw = readFileSync(HISTORY_PATH, "utf8");
  const lines = raw.endsWith("\n")
    ? raw.slice(0, -1).split("\n")
    : raw.split("\n");
  if (
    !raw.endsWith("\n") ||
    lines.length === 0 ||
    lines.some((line) => !line.trim())
  ) {
    fail("tutorial-sync-history.jsonl 必须是非空、逐行 JSON 且以换行结尾");
  }

  const audits: TutorialAudit[] = [];
  for (const [index, line] of lines.entries()) {
    let audit: TutorialAudit;
    try {
      audit = JSON.parse(line) as TutorialAudit;
    } catch {
      fail(`tutorial-sync-history.jsonl 第 ${index + 1} 行不是有效 JSON`);
    }
    if (
      audit.schema !== 1 ||
      audit.sequence !== index + 1 ||
      !["bootstrap", "source-only", "tutorial-sync"].includes(audit.mode) ||
      typeof audit.actor !== "string" ||
      !audit.actor ||
      typeof audit.at !== "string" ||
      !Number.isFinite(Date.parse(audit.at)) ||
      typeof audit.note !== "string" ||
      audit.note.length < 8 ||
      !/^[a-f0-9]{64}$/.test(audit.snapshotSha256)
    ) {
      fail(`tutorial-sync-history.jsonl 第 ${index + 1} 行字段或序号无效`);
    }
    const expectedPrevious =
      index === 0 ? null : sha256(stable(audits[index - 1]));
    if (audit.previousAuditSha256 !== expectedPrevious) {
      fail(`tutorial-sync-history.jsonl 第 ${index + 1} 行哈希链断裂`);
    }
    if ((index === 0) !== (audit.mode === "bootstrap")) {
      fail("tutorial-sync-history.jsonl 只能第一条记录使用 bootstrap 模式");
    }
    for (const field of [
      "sourceChanged",
      "registryChanged",
      "contentChanged",
      "mediaChanged",
      "added",
      "retired",
    ] as const) {
      if (
        !Array.isArray(audit[field]) ||
        audit[field].some((id) => typeof id !== "string")
      ) {
        fail(`tutorial-sync-history.jsonl 第 ${index + 1} 行 ${field} 无效`);
      }
    }
    if (
      audit.caseChanged !== undefined &&
      (!Array.isArray(audit.caseChanged) ||
        audit.caseChanged.some((id) => typeof id !== "string"))
    ) {
      fail(`tutorial-sync-history.jsonl 第 ${index + 1} 行 caseChanged 无效`);
    }
    if (
      audit.identityChanged !== undefined &&
      (!Array.isArray(audit.identityChanged) ||
        audit.identityChanged.some((id) => typeof id !== "string"))
    ) {
      fail(
        `tutorial-sync-history.jsonl 第 ${index + 1} 行 identityChanged 无效`,
      );
    }
    audits.push(audit);
  }
  const expectedSnapshot = sha256(stable(manifest));
  if (audits.at(-1)?.snapshotSha256 !== expectedSnapshot) {
    fail(
      "tutorial-sync-history.jsonl 最后一条记录与 tutorial-sync.json 快照不一致",
    );
  }

  if (!existsSync(HISTORY_ANCHOR_PATH))
    fail("缺少 tutorial-sync-history-head.json 历史锚点");
  let anchor: TutorialHistoryAnchor;
  try {
    anchor = JSON.parse(
      readFileSync(HISTORY_ANCHOR_PATH, "utf8"),
    ) as TutorialHistoryAnchor;
  } catch {
    fail("tutorial-sync-history-head.json 不是有效 JSON");
  }
  if (stable(anchor) !== stable(historyAnchor(raw, audits))) {
    fail(
      "tutorial-sync-history.jsonl 与历史锚点不一致，既有审计记录可能被改写",
    );
  }

  const baseline = committedHistoryBaseline();
  if (baseline !== null && !raw.startsWith(baseline)) {
    fail(
      "tutorial-sync-history.jsonl 必须以可信 Git 基线的完整字节内容为前缀，只能追加",
    );
  }
  return audits;
}

export function accept(
  before: TutorialSnapshot | null,
  after: TutorialSnapshot,
  args: TutorialCliArgs,
): void {
  if (!args.note || args.note.length < 8)
    fail("accept 必须提供至少 8 个字符的 --note，说明对应功能/教程变化");
  if (!before && !args.bootstrap)
    fail("首次建立同步快照必须显式使用 --bootstrap");
  if (before && args.bootstrap)
    fail("tutorial-sync.json 已存在，不能再次 --bootstrap");

  let history: TutorialAudit[] = [];
  if (before) {
    history = readAndValidateHistory(before);
  } else if (existsSync(HISTORY_PATH) || existsSync(HISTORY_ANCHOR_PATH)) {
    fail("首次 bootstrap 前不得存在旧的教程同步历史或历史锚点");
  }

  const sourceChanged = changedIds(before, after, "sourceHash");
  const registryChanged = changedIds(before, after, "registryHash");
  const contentChanged = changedIds(before, after, "contentHash");
  const mediaChanged = changedIds(before, after, "mediaHash");
  const identityChanged = changedIds(before, after, "entryIdentityHash");
  const allIds = new Set(changedCapabilityIds(before, after));
  const caseChanged = changedCaseIds(before, after);
  const added = addedCapabilityIds(before, after);
  const retired = retiredCapabilityIds(before, after);
  const retireSet = new Set(args.retire);

  if (retireSet.size !== args.retire.length)
    fail("--retire 不得重复同一个稳定 ID");
  const unconfirmedRetirements = retired.filter((id) => !retireSet.has(id));
  const unexpectedRetirements = args.retire.filter(
    (id) => !retired.includes(id),
  );
  if (unconfirmedRetirements.length) {
    fail(
      `能力稳定 ID 不得静默删除；确认下线请为每项添加 --retire：${unconfirmedRetirements.join(", ")}`,
    );
  }
  if (unexpectedRetirements.length) {
    fail(`--retire 与实际删除能力不一致：${unexpectedRetirements.join(", ")}`);
  }
  if (args.sourceOnly) {
    const policyErrors = sourceOnlyPolicyErrors({
      sourceChanged,
      identityChanged,
      ids: args.ids,
      added,
      retired,
      caseChanged,
      registryChanged,
    });
    if (policyErrors.length) fail(policyErrors.join("\n"));
  }

  if (before) {
    for (const id of allIds) {
      const oldValue = before.capabilities[id];
      const newValue = after.capabilities[id];
      if (!oldValue || !newValue) continue;
      const contentHashChanged = oldValue.contentHash !== newValue.contentHash;
      const mediaHashChanged = oldValue.mediaHash !== newValue.mediaHash;
      const contentVersionRaised =
        newValue.contentVersion > oldValue.contentVersion;
      const mediaVersionRaised = newValue.mediaVersion > oldValue.mediaVersion;
      const mediaKeyChanged = oldValue.mediaKey !== newValue.mediaKey;
      const registryHashChanged =
        oldValue.registryHash !== newValue.registryHash;

      if (
        newValue.contentVersion !== oldValue.contentVersion &&
        !contentVersionRaised
      ) {
        fail(`${id}: contentVersion 不得降低`);
      }
      if (contentHashChanged !== contentVersionRaised) {
        fail(`${id}: 教程正文哈希变化与 contentVersion 递增必须同时发生`);
      }
      if (
        !mediaKeyChanged &&
        newValue.mediaVersion !== oldValue.mediaVersion &&
        !mediaVersionRaised
      ) {
        fail(`${id}: mediaVersion 不得降低`);
      }
      if (!mediaKeyChanged && mediaHashChanged !== mediaVersionRaised) {
        fail(`${id}: 教程媒体哈希变化与 mediaVersion 递增必须同时发生`);
      }
      const tutorialUpdated =
        (contentHashChanged && contentVersionRaised) ||
        (mediaHashChanged && mediaVersionRaised);
      if (registryHashChanged && !tutorialUpdated) {
        fail(
          `${id}: 能力标题/分类/别名/CTA/权限已变化，必须同步更新教程正文或媒体并提高对应版本`,
        );
      }
      const identityIntroduced =
        !oldValue.entryIdentityHash && !!newValue.entryIdentityHash;
      if (
        identityChanged.includes(id) &&
        !identityIntroduced &&
        !tutorialUpdated
      ) {
        fail(
          `${id}: 入口身份已变化；请同步更新教程正文/媒体并提高版本后用普通 tutorials:accept（不可 --source-only）`,
        );
      }
      if (sourceChanged.includes(id) && !args.sourceOnly && !tutorialUpdated) {
        fail(
          identityChanged.includes(id) && !identityIntroduced
            ? `${id}: 入口身份已变化；请同步更新教程正文/媒体并提高版本后用普通 tutorials:accept（不可 --source-only）`
            : `${id}: 真实入口语义已变化；请同步更新教程正文/媒体并提高版本，或以 --source-only --ids ${id} --note 审计接受等价重构`,
        );
      }
    }
    for (const id of caseChanged) {
      const oldValue = before.cases?.[id];
      const newValue = after.cases[id];
      if (!oldValue || !newValue) continue;
      const hashChanged = oldValue.contentHash !== newValue.contentHash;
      const versionRaised = newValue.contentVersion > oldValue.contentVersion;
      if (
        newValue.contentVersion !== oldValue.contentVersion &&
        !versionRaised
      ) {
        fail(`${id}: 案例 contentVersion 不得降低`);
      }
      if (hashChanged !== versionRaised) {
        fail(`${id}: 案例正文哈希变化与 contentVersion 递增必须同时发生`);
      }
    }
  }

  if (before && allIds.size === 0 && caseChanged.length === 0)
    fail("当前能力、教程、入口、案例与媒体没有待接受的变化");
  const serialized = `${JSON.stringify(JSON.parse(stable(after)), null, 2)}\n`;
  writeAtomic(MANIFEST_PATH, serialized);
  const audit: TutorialAudit = {
    schema: 1,
    sequence: history.length + 1,
    previousAuditSha256: history.length ? sha256(stable(history.at(-1))) : null,
    at: new Date().toISOString(),
    actor: process.env.GITHUB_ACTOR || process.env.USER || "unknown",
    mode: args.bootstrap
      ? "bootstrap"
      : args.sourceOnly
        ? "source-only"
        : "tutorial-sync",
    note: args.note,
    sourceChanged,
    registryChanged,
    contentChanged,
    mediaChanged,
    caseChanged,
    identityChanged,
    added,
    retired,
    snapshotSha256: sha256(stable(after)),
  };
  appendFileSync(HISTORY_PATH, `${stable(audit)}\n`, {
    encoding: "utf8",
    mode: 0o644,
    flag: "a",
  });
  const nextHistory = [...history, audit];
  writeHistoryAnchor(nextHistory);
  readAndValidateHistory(after);
  console.log(
    `tutorials:accept OK · ${audit.mode} · ${allIds.size} capability snapshots changed · ${caseChanged.length} case snapshots changed`,
  );
}
