/**
 * Static verified-replay and public-safety evidence validation for tutorial
 * cases in `scripts/check-v5-tutorials.ts`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TUTORIAL_CASES } from "../../../packages/web-react/src/lib/tutorialCaseCatalog.ts";
import {
  isPrivatePublicReplayField,
  validatePublicCheckEvidence,
} from "../../../packages/web-react/src/lib/tutorialReplayContract.ts";
import { WEB_ROOT, fail, sha256, stable } from "./shared.ts";

const PUBLIC_MESSAGE_ROLES = new Set([
  "user",
  "assistant",
  "thinking",
  "tool",
  "agent-group",
  "plan",
  "goal",
  "permission",
  "delegate-progress",
  "runtime-event",
  "system",
]);

const FORBIDDEN_PUBLIC_TEXT =
  /claudeai\.chat|\/root\/|\/home\/(?:agent|openclaude)\/|\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{16,}|\beyJ[A-Za-z0-9_-]{20,}\.|\b(?:trace|request|session|peer|container)[-_ ]?id\b/i;

export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${label} 必须是 JSON object`);
  return value as Record<string, unknown>;
}

export function stringField(
  value: Record<string, unknown>,
  field: string,
  label: string,
): string {
  const result = value[field];
  if (typeof result !== "string" || !result.trim())
    fail(`${label}.${field} 必须是非空字符串`);
  return result;
}

export function integerField(
  value: Record<string, unknown>,
  field: string,
  label: string,
): number {
  const result = value[field];
  if (!Number.isSafeInteger(result) || (result as number) < 0)
    fail(`${label}.${field} 必须是非负安全整数`);
  return result as number;
}

export function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (stable(actual) !== stable(wanted))
    fail(`${label} 字段不符：${actual.join(", ")}`);
}

function parseJsonFile(
  path: string,
  label: string,
): {
  bytes: Buffer;
  value: unknown;
} {
  if (!existsSync(path)) fail(`${label} 文件不存在`);
  const bytes = readFileSync(path);
  try {
    return { bytes, value: JSON.parse(bytes.toString("utf8")) };
  } catch {
    fail(`${label} 不是有效 JSON`);
  }
}

export function assertPublicValue(value: unknown, label: string): void {
  if (typeof value === "string") {
    if (FORBIDDEN_PUBLIC_TEXT.test(value))
      fail(`${label} 含禁止公开的身份、路径或凭据`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertPublicValue(entry, `${label}[${index}]`),
    );
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isPrivatePublicReplayField(key))
      fail(`${label}.${key} 是禁止公开的生产身份字段`);
    assertPublicValue(entry, `${label}.${key}`);
  }
}

function validatePublicMessage(
  raw: unknown,
  caseId: string,
  ordinal: number,
): { id: string; ts: number } {
  const message = record(raw, `${caseId}: message ${ordinal}`);
  const id = stringField(message, "id", `${caseId}: message ${ordinal}`);
  if (!/^(?:msg|tutorial)-[a-z0-9][a-z0-9-]*$/.test(id))
    fail(`${caseId}: message ${ordinal} 必须使用脱敏公共 ID`);
  const role = stringField(message, "role", `${caseId}: message ${ordinal}`);
  if (!PUBLIC_MESSAGE_ROLES.has(role))
    fail(`${caseId}: message ${ordinal} role 无效`);
  if (typeof message.text !== "string")
    fail(`${caseId}: message ${ordinal}.text 必须是字符串`);
  const ts = integerField(message, "ts", `${caseId}: message ${ordinal}`);
  const media = message._media;
  if (media !== undefined) {
    if (!Array.isArray(media))
      fail(`${caseId}: message ${ordinal}._media 必须是数组`);
    for (const [index, entry] of media.entries()) {
      const item = record(entry, `${caseId}: media ${ordinal}/${index}`);
      if ("base64" in item || "localSrc" in item || item.hidden === true)
        fail(`${caseId}: 公开媒体不得内嵌 base64、blob 或隐藏附件`);
      const url = stringField(
        item,
        "url",
        `${caseId}: media ${ordinal}/${index}`,
      );
      if (!url.startsWith(`/tutorials/cases/${caseId}/media/`))
        fail(`${caseId}: 公开媒体必须绑定当前案例的同源静态目录`);
    }
  }
  assertPublicValue(message, `${caseId}: message ${ordinal}`);
  return { id, ts };
}

type ValidatedReplayManifest = {
  bytes: Buffer;
  messageCount: number;
  messages: unknown[];
};

function validateReplayManifest(
  caseId: string,
  messagesPath: string,
  publicRoot: string,
): ValidatedReplayManifest {
  const expectedManifestPath = `/tutorials/cases/${caseId}/messages-manifest.json`;
  if (messagesPath !== expectedManifestPath)
    fail(`${caseId}: replay manifest 路径必须绑定案例 ID`);
  const parsed = parseJsonFile(
    join(publicRoot, messagesPath),
    `${caseId}: replay manifest`,
  );
  const manifest = record(parsed.value, `${caseId}: replay manifest`);
  exactKeys(
    manifest,
    ["schemaVersion", "caseId", "messageCount", "pages"],
    `${caseId}: replay manifest`,
  );
  if (manifest.schemaVersion !== 1 || manifest.caseId !== caseId)
    fail(`${caseId}: replay manifest schema/caseId 不一致`);
  const messageCount = integerField(
    manifest,
    "messageCount",
    `${caseId}: replay manifest`,
  );
  if (
    messageCount < 2 ||
    !Array.isArray(manifest.pages) ||
    manifest.pages.length < 1
  )
    fail(`${caseId}: replay manifest 缺少完整分页`);

  const messages: unknown[] = [];
  const ids = new Set<string>();
  let lastTs = -1;
  for (const [pageIndex, rawPageMeta] of manifest.pages.entries()) {
    const pageMeta = record(rawPageMeta, `${caseId}: page meta ${pageIndex}`);
    exactKeys(
      pageMeta,
      ["path", "sha256", "bytes", "messageCount", "startOrdinal"],
      `${caseId}: page meta ${pageIndex}`,
    );
    const pageNumber = String(pageIndex + 1).padStart(4, "0");
    const pagePath = stringField(
      pageMeta,
      "path",
      `${caseId}: page meta ${pageIndex}`,
    );
    if (pagePath !== `/tutorials/cases/${caseId}/messages-${pageNumber}.json`)
      fail(`${caseId}: replay 页路径或顺序不正确`);
    const expectedSha = stringField(
      pageMeta,
      "sha256",
      `${caseId}: page meta ${pageIndex}`,
    );
    if (!/^[a-f0-9]{64}$/.test(expectedSha))
      fail(`${caseId}: replay 页 SHA-256 无效`);
    const expectedBytes = integerField(
      pageMeta,
      "bytes",
      `${caseId}: page meta ${pageIndex}`,
    );
    const expectedCount = integerField(
      pageMeta,
      "messageCount",
      `${caseId}: page meta ${pageIndex}`,
    );
    const startOrdinal = integerField(
      pageMeta,
      "startOrdinal",
      `${caseId}: page meta ${pageIndex}`,
    );
    if (startOrdinal !== messages.length || expectedCount < 1)
      fail(`${caseId}: replay 页游标不连续`);
    const pageParsed = parseJsonFile(
      join(publicRoot, pagePath),
      `${caseId}: replay page ${pageIndex}`,
    );
    if (
      pageParsed.bytes.length !== expectedBytes ||
      sha256(pageParsed.bytes) !== expectedSha
    )
      fail(`${caseId}: replay 页字节或哈希不一致`);
    const page = record(
      pageParsed.value,
      `${caseId}: replay page ${pageIndex}`,
    );
    exactKeys(
      page,
      ["schemaVersion", "caseId", "pageIndex", "startOrdinal", "messages"],
      `${caseId}: replay page ${pageIndex}`,
    );
    if (
      page.schemaVersion !== 1 ||
      page.caseId !== caseId ||
      page.pageIndex !== pageIndex ||
      page.startOrdinal !== startOrdinal ||
      !Array.isArray(page.messages) ||
      page.messages.length !== expectedCount
    ) {
      fail(`${caseId}: replay 页 schema、案例、游标或计数不一致`);
    }
    for (const rawMessage of page.messages) {
      const validated = validatePublicMessage(
        rawMessage,
        caseId,
        messages.length,
      );
      if (ids.has(validated.id)) fail(`${caseId}: replay message ID 重复`);
      if (validated.ts < lastTs) fail(`${caseId}: replay 时间顺序倒退`);
      ids.add(validated.id);
      lastTs = validated.ts;
      messages.push(rawMessage);
    }
  }
  if (messages.length !== messageCount)
    fail(`${caseId}: replay manifest 总消息数不一致`);
  assertPublicValue(manifest, `${caseId}: replay manifest`);
  return { bytes: parsed.bytes, messageCount, messages };
}

export function validateVerifiedEvidenceForTest(
  item: (typeof TUTORIAL_CASES)[number],
  publicRoot = join(WEB_ROOT, "public"),
): void {
  const caseId = item.id;
  const replay = record(item.replay, `${caseId}: replay`);
  const messagesPath = stringField(replay, "messagesPath", `${caseId}: replay`);
  const checkReportPath = stringField(
    replay,
    "checkReport",
    `${caseId}: replay`,
  );
  if (checkReportPath !== `/tutorials/cases/${caseId}/checks.json`)
    fail(`${caseId}: checks 路径必须绑定案例 ID`);
  const provenance = record(replay.provenance, `${caseId}: provenance`);
  const runIds = provenance.runIds;
  if (
    provenance.repeatRuns !== 3 ||
    !Array.isArray(runIds) ||
    runIds.length !== 3 ||
    stable(runIds) !== stable(["run-1", "run-2", "run-3"]) ||
    new Set(runIds).size !== 3 ||
    !/^[a-f0-9]{64}$/.test(String(provenance.inputSha256)) ||
    !/^[a-f0-9]{64}$/.test(String(provenance.messagesSha256)) ||
    !Number.isFinite(Date.parse(String(provenance.capturedAt)))
  ) {
    fail(`${caseId}: provenance 缺少三次独立运行或完整哈希证据`);
  }
  for (const field of ["release", "agentId", "modelId", "engine"] as const) {
    stringField(provenance, field, `${caseId}: provenance`);
  }

  const manifest = validateReplayManifest(caseId, messagesPath, publicRoot);
  if (
    manifest.bytes.length !== provenance.bytes ||
    sha256(manifest.bytes) !== provenance.messagesSha256 ||
    manifest.messageCount !== provenance.messageCount
  ) {
    fail(`${caseId}: replay manifest 字节、哈希或总消息数与 provenance 不一致`);
  }

  const parsedChecks = parseJsonFile(
    join(publicRoot, checkReportPath),
    `${caseId}: checks`,
  );
  const checks = record(parsedChecks.value, `${caseId}: checks`);
  exactKeys(
    checks,
    ["schemaVersion", "caseId", "input", "selectedRunId", "runs", "artifacts"],
    `${caseId}: checks`,
  );
  if (checks.schemaVersion !== 1 || checks.caseId !== caseId)
    fail(`${caseId}: checks schema/caseId 不一致`);

  const input = record(checks.input, `${caseId}: checks.input`);
  exactKeys(input, ["path", "sha256", "bytes"], `${caseId}: checks.input`);
  const inputPath = stringField(input, "path", `${caseId}: checks.input`);
  if (inputPath !== `/tutorials/cases/${caseId}/input.json`)
    fail(`${caseId}: input 资产路径必须绑定案例 ID`);
  const inputSha = stringField(input, "sha256", `${caseId}: checks.input`);
  const inputBytes = integerField(input, "bytes", `${caseId}: checks.input`);
  const parsedInput = parseJsonFile(
    join(publicRoot, inputPath),
    `${caseId}: input asset`,
  );
  if (
    inputSha !== provenance.inputSha256 ||
    parsedInput.bytes.length !== inputBytes ||
    sha256(parsedInput.bytes) !== inputSha
  ) {
    fail(`${caseId}: input 资产字节/哈希与 checks/provenance 不一致`);
  }
  const inputAsset = record(parsedInput.value, `${caseId}: input asset`);
  exactKeys(
    inputAsset,
    ["schemaVersion", "caseId", "starterPrompt", "materials"],
    `${caseId}: input asset`,
  );
  if (
    inputAsset.schemaVersion !== 1 ||
    inputAsset.caseId !== caseId ||
    inputAsset.starterPrompt !== item.starterPrompt ||
    stable(inputAsset.materials) !== stable(item.inputMaterials)
  )
    fail(`${caseId}: input 资产未与 catalog 冻结指令和材料逐字绑定`);

  const selectedRunId = stringField(
    checks,
    "selectedRunId",
    `${caseId}: checks`,
  );
  if (!runIds.includes(selectedRunId))
    fail(`${caseId}: selectedRunId 不属于 provenance 三次运行`);
  if (!Array.isArray(checks.runs) || checks.runs.length !== 3)
    fail(`${caseId}: checks 必须包含恰好三次运行`);
  const reportRunIds = new Set<string>();
  const expectedCheckTitles = new Set(item.checks.map((check) => check.title));
  for (const [index, rawRun] of checks.runs.entries()) {
    const run = record(rawRun, `${caseId}: checks.run ${index}`);
    exactKeys(
      run,
      ["runId", "status", "agentId", "modelId", "engine", "checks"],
      `${caseId}: checks.run ${index}`,
    );
    const runId = stringField(run, "runId", `${caseId}: checks.run ${index}`);
    if (
      run.status !== "passed" ||
      !runIds.includes(runId) ||
      reportRunIds.has(runId) ||
      run.agentId !== provenance.agentId ||
      run.modelId !== provenance.modelId ||
      run.engine !== provenance.engine
    ) {
      fail(`${caseId}: checks 运行身份、状态或唯一性不一致`);
    }
    reportRunIds.add(runId);
    if (
      !Array.isArray(run.checks) ||
      run.checks.length !== expectedCheckTitles.size
    )
      fail(`${caseId}: 每次运行都必须覆盖全部确定性验收`);
    const seenChecks = new Set<string>();
    for (const [checkIndex, rawCheck] of run.checks.entries()) {
      const check = record(
        rawCheck,
        `${caseId}: run ${index} check ${checkIndex}`,
      );
      exactKeys(
        check,
        [
          "title",
          "status",
          "evidencePath",
          "evidenceSha256",
          "evidenceBytes",
        ],
        `${caseId}: run ${index} check ${checkIndex}`,
      );
      const title = stringField(
        check,
        "title",
        `${caseId}: run ${index} check ${checkIndex}`,
      );
      if (
        check.status !== "passed" ||
        !expectedCheckTitles.has(title) ||
        seenChecks.has(title) ||
        !/^[a-f0-9]{64}$/.test(String(check.evidenceSha256))
      ) {
        fail(`${caseId}: 运行验收状态、标题或证据哈希无效`);
      }
      const evidencePath = stringField(
        check,
        "evidencePath",
        `${caseId}: run ${index} check ${checkIndex}`,
      );
      if (
        !evidencePath.startsWith(
          `/tutorials/cases/${caseId}/evidence/${runId}/`,
        ) ||
        !evidencePath.endsWith(".json")
      )
        fail(`${caseId}: 验收证据路径必须绑定案例和公开运行别名`);
      const evidenceBytes = integerField(
        check,
        "evidenceBytes",
        `${caseId}: run ${index} check ${checkIndex}`,
      );
      const evidence = parseJsonFile(
        join(publicRoot, evidencePath),
        `${caseId}: run ${index} check ${checkIndex} evidence`,
      );
      if (
        evidence.bytes.length !== evidenceBytes ||
        sha256(evidence.bytes) !== check.evidenceSha256
      )
        fail(`${caseId}: 验收证据字节或哈希不一致`);
      validatePublicCheckEvidence(evidence.value, {
        caseId,
        runId,
        checkTitle: title,
      });
      assertPublicValue(
        evidence.value,
        `${caseId}: run ${index} check ${checkIndex} evidence`,
      );
      seenChecks.add(title);
    }
  }

  const actualArtifacts = replay.actualArtifacts;
  if (!Array.isArray(actualArtifacts) || actualArtifacts.length < 1)
    fail(`${caseId}: verified replay 必须声明实际下载产物`);
  if (!Array.isArray(checks.artifacts))
    fail(`${caseId}: checks.artifacts 必须是数组`);
  if (stable(actualArtifacts) !== stable(checks.artifacts))
    fail(`${caseId}: catalog 与 checks 的实际产物清单不一致`);
  const expectedArtifactTitles = new Set(
    item.artifacts.map((artifact) => artifact.title),
  );
  const actualArtifactTitles = new Set(
    actualArtifacts.map((artifact) =>
      stringField(
        record(artifact, `${caseId}: artifact`),
        "title",
        `${caseId}: artifact`,
      ),
    ),
  );
  for (const title of expectedArtifactTitles) {
    if (!actualArtifactTitles.has(title))
      fail(`${caseId}: 缺少预期实际产物 ${title}`);
  }
  for (const [index, rawArtifact] of actualArtifacts.entries()) {
    const artifact = record(rawArtifact, `${caseId}: artifact ${index}`);
    exactKeys(
      artifact,
      ["title", "path", "sha256", "bytes", "mimeType"],
      `${caseId}: artifact ${index}`,
    );
    stringField(artifact, "title", `${caseId}: artifact ${index}`);
    stringField(artifact, "mimeType", `${caseId}: artifact ${index}`);
    const path = stringField(artifact, "path", `${caseId}: artifact ${index}`);
    if (!path.startsWith(`/tutorials/cases/${caseId}/artifacts/`))
      fail(`${caseId}: 实际产物路径必须绑定案例 ID`);
    const expectedSha = stringField(
      artifact,
      "sha256",
      `${caseId}: artifact ${index}`,
    );
    if (!/^[a-f0-9]{64}$/.test(expectedSha))
      fail(`${caseId}: 实际产物哈希无效`);
    const expectedBytes = integerField(
      artifact,
      "bytes",
      `${caseId}: artifact ${index}`,
    );
    const bytes = readFileSync(join(publicRoot, path));
    if (bytes.length !== expectedBytes || sha256(bytes) !== expectedSha)
      fail(`${caseId}: 实际产物字节或哈希不一致`);
  }
  assertPublicValue(parsedChecks.value, `${caseId}: checks`);
  assertPublicValue(parsedInput.value, `${caseId}: input asset`);
}
