/**
 * Flagship real-world tutorial case catalog validation for
 * `scripts/check-v5-tutorials.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  TUTORIAL_CASES,
  TUTORIAL_CASE_IDS,
} from "../../../packages/web-react/src/lib/tutorialCaseCatalog.ts";
import { FEATURE_IDS, WEB_ROOT, fail, sha256, stable } from "./shared.ts";
import {
  assertPublicValue,
  exactKeys,
  record,
  stringField,
  validateVerifiedEvidenceForTest,
} from "./verifiedEvidence.ts";

export function validateCaseCatalog(): void {
  if (TUTORIAL_CASES.length !== 12 || TUTORIAL_CASE_IDS.length !== 12)
    fail("场景教程必须固定包含 12 个旗舰案例");
  if (new Set(TUTORIAL_CASE_IDS).size !== TUTORIAL_CASE_IDS.length)
    fail("场景教程稳定 ID 不得重复");

  const expectedCounts = { research: 5, coding: 5, general: 2 } as const;
  for (const [category, count] of Object.entries(expectedCounts)) {
    const actual = TUTORIAL_CASES.filter(
      (item) => item.category === category,
    ).length;
    if (actual !== count)
      fail(`场景教程 ${category} 应有 ${count} 个，实际 ${actual} 个`);
  }

  const registeredIds = new Set<string>(TUTORIAL_CASE_IDS);
  const expectedFieldReportIds = new Set([
    "research-bike-demand",
    "coding-swe-bench-fix",
  ]);
  const actualFieldReportIds = new Set(
    TUTORIAL_CASES.filter((item) => item.fieldReport).map((item) => item.id),
  );
  if (
    stable([...actualFieldReportIds].sort()) !==
    stable([...expectedFieldReportIds].sort())
  )
    fail("观察记录当前只能绑定两次已有证据的真实实跑");

  const seenIds = new Set<string>();
  for (const item of TUTORIAL_CASES) {
    if (!registeredIds.has(item.id) || seenIds.has(item.id))
      fail(`${item.id}: 案例 ID 未登记或重复`);
    seenIds.add(item.id);
    if (!Number.isSafeInteger(item.contentVersion) || item.contentVersion < 1)
      fail(`${item.id}: contentVersion 必须是正整数`);
    if (
      item.title.trim().length < 8 ||
      item.summary.trim().length < 30 ||
      item.outcome.trim().length < 20 ||
      item.starterPrompt.trim().length < 100
    ) {
      fail(`${item.id}: 标题、摘要、结果或开工指令过于表面`);
    }
    if (
      item.sources.length < 2 ||
      item.inputMaterials.length < 1 ||
      item.stages.length < 4 ||
      item.artifacts.length < 1 ||
      item.checks.length < 2
    ) {
      fail(`${item.id}: 缺少来源、输入、全流程、产物或确定性验收`);
    }
    for (const capabilityId of item.capabilityIds) {
      if (!FEATURE_IDS.has(capabilityId))
        fail(`${item.id}: 引用了未知产品能力 ${capabilityId}`);
    }
    const officialAgents = {
      "research-assistant": { name: "科研助手", model: "deepseek-v4-flash" },
      "coding-assistant": { name: "编程助手", model: "glm-5.3-zai" },
      "office-assistant": { name: "办公助手", model: "MiniMax-M3" },
    } as const;
    const officialAgent = officialAgents[item.suggestion.agentId];
    if (
      !officialAgent ||
      item.suggestion.agentName !== officialAgent.name ||
      item.suggestion.modelId !== officialAgent.model ||
      !item.suggestion.modelGuidance.trim() ||
      !item.suggestion.why.trim()
    ) {
      fail(`${item.id}: 建议 Agent/模型必须与产品官方登记一致`);
    }
    const stageIds = new Set<string>();
    for (const stage of item.stages) {
      if (!stage.id.trim() || stageIds.has(stage.id))
        fail(`${item.id}: 阶段 ID 为空或重复 ${stage.id}`);
      stageIds.add(stage.id);
      if (
        !stage.input.trim() ||
        !stage.operation.trim() ||
        !stage.output.trim() ||
        stage.visibleProcess.length < 2 ||
        stage.acceptance.length < 2
      ) {
        fail(
          `${item.id}/${stage.id}: 未完整说明输入、操作、可见过程、输出与验收`,
        );
      }
    }
    for (const source of item.sources) {
      let url: URL;
      try {
        url = new URL(source.url);
      } catch {
        fail(`${item.id}: 来源 URL 无效 ${source.url}`);
      }
      if (url.protocol !== "https:" || !url.hostname)
        fail(`${item.id}: 来源必须使用 HTTPS ${source.url}`);
      if (!source.license.trim() || !source.usageNote.trim())
        fail(`${item.id}: 来源必须写明许可与使用边界 ${source.url}`);
    }
    for (const [inputIndex, input] of item.inputMaterials.entries()) {
      if (
        !input.revision.trim() ||
        !/^[a-f0-9]{64}$/.test(input.sha256) ||
        !Number.isSafeInteger(input.bytes) ||
        input.bytes < 1
      ) {
        fail(
          `${item.id}: 输入 ${inputIndex + 1} 缺少固定 revision/SHA-256/字节数`,
        );
      }
      if (
        !input.sourceUrl &&
        !input.assetPath &&
        input.inlineContent === undefined
      )
        fail(
          `${item.id}: 输入 ${inputIndex + 1} 必须指向固定来源、静态资产或内联字节`,
        );
      if (input.sourceUrl) {
        let sourceUrl: URL;
        try {
          sourceUrl = new URL(input.sourceUrl);
        } catch {
          fail(`${item.id}: 输入来源 URL 无效 ${input.sourceUrl}`);
        }
        if (sourceUrl.protocol !== "https:")
          fail(`${item.id}: 输入来源必须使用 HTTPS ${input.sourceUrl}`);
      }
      const immutableGitSource =
        input.sourceUrl !== undefined &&
        /^https:\/\/codeload\.github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/tar\.gz\/[a-f0-9]{40}$/.test(
          input.sourceUrl,
        ) &&
        /^[a-f0-9]{40}$/.test(input.revision) &&
        input.sourceUrl.endsWith(`/${input.revision}`);
      if (
        input.inlineContent === undefined &&
        !immutableGitSource &&
        !input.assetPath
      )
        fail(`${item.id}: 可变外部输入必须发布同案例静态冻结副本`);
      if (input.assetPath) {
        if (input.inlineContent !== undefined) {
          if (!input.assetPath.startsWith(`tutorialCaseCatalog.ts#${item.id}/`))
            fail(`${item.id}: 内联输入定位符必须绑定当前案例`);
        } else {
          if (
            !input.assetPath.startsWith(`/tutorials/cases/${item.id}/inputs/`)
          )
            fail(`${item.id}: 输入资产路径必须绑定当前案例`);
          const bytes = readFileSync(join(WEB_ROOT, "public", input.assetPath));
          if (bytes.length !== input.bytes || sha256(bytes) !== input.sha256)
            fail(`${item.id}: 输入资产字节或哈希不一致`);
        }
      }
      if (input.inlineContent !== undefined) {
        const bytes = Buffer.from(input.inlineContent, "utf8");
        if (bytes.length !== input.bytes || sha256(bytes) !== input.sha256)
          fail(`${item.id}: 内联输入字节或哈希不一致`);
      }
      const frozenDescription = `${input.title}\n${input.description}\n${input.preparation}`;
      if (
        /运行时再(?:选择|任选)|请.{0,8}运行时.{0,8}(?:选择|任选)|待选择/i.test(
          frozenDescription,
        )
      )
        fail(`${item.id}: 输入 ${inputIndex + 1} 仍要求运行时再选择，未冻结`);
    }

    if (item.fieldReport) {
      const report = record(item.fieldReport, `${item.id}: field report`);
      exactKeys(
        report,
        [
          "status",
          "sourceLabel",
          "sourceUrl",
          "userScene",
          "obstacle",
          "input",
          "duration",
          "journey",
          "metrics",
          "result",
          "limitations",
          "visual",
        ],
        `${item.id}: field report`,
      );
      if (report.status !== "observed_not_verified")
        fail(`${item.id}: 真实实跑观察记录不得伪装成公开验证结果`);
      const sourceUrl = new URL(
        stringField(report, "sourceUrl", `${item.id}: field report`),
      );
      if (sourceUrl.protocol !== "https:" || !sourceUrl.hostname)
        fail(`${item.id}: field report 来源必须使用 HTTPS`);
      for (const field of [
        "sourceLabel",
        "userScene",
        "obstacle",
        "input",
        "duration",
        "result",
      ]) {
        stringField(report, field, `${item.id}: field report`);
      }
      if (
        report.visual !== "bike-model-comparison" &&
        report.visual !== "astropy-patch"
      ) {
        fail(`${item.id}: field report 使用未知结果可视化`);
      }
      if (!Array.isArray(report.journey) || report.journey.length < 4)
        fail(`${item.id}: field report 必须展示至少四段可见过程`);
      report.journey.forEach((rawStep, index) => {
        const step = record(rawStep, `${item.id}: field report journey ${index}`);
        exactKeys(
          step,
          ["title", "evidence"],
          `${item.id}: field report journey ${index}`,
        );
        stringField(step, "title", `${item.id}: field report journey ${index}`);
        stringField(
          step,
          "evidence",
          `${item.id}: field report journey ${index}`,
        );
      });
      if (!Array.isArray(report.metrics) || report.metrics.length < 3)
        fail(`${item.id}: field report 必须展示至少三项真实结果`);
      report.metrics.forEach((rawMetric, index) => {
        const metric = record(
          rawMetric,
          `${item.id}: field report metric ${index}`,
        );
        exactKeys(
          metric,
          ["label", "value", "detail"],
          `${item.id}: field report metric ${index}`,
        );
        stringField(
          metric,
          "label",
          `${item.id}: field report metric ${index}`,
        );
        stringField(
          metric,
          "value",
          `${item.id}: field report metric ${index}`,
        );
        stringField(
          metric,
          "detail",
          `${item.id}: field report metric ${index}`,
        );
      });
      if (!Array.isArray(report.limitations) || report.limitations.length < 2)
        fail(`${item.id}: field report 必须公开至少两项限制`);
      report.limitations.forEach((limitation, index) => {
        if (typeof limitation !== "string" || !limitation.trim())
          fail(`${item.id}: field report limitation ${index} 必须是非空字符串`);
      });
      assertPublicValue(report, `${item.id}: field report`);
      if (item.replay.status !== "pending_capture")
        fail(`${item.id}: 观察记录不得替代公开 replay 验证状态`);
    }

    if (item.replay.status === "pending_capture") {
      if (
        item.replay.messagesPath !== undefined ||
        item.replay.provenance !== undefined ||
        item.replay.checkReport !== undefined ||
        item.replay.actualArtifacts !== undefined ||
        !item.replay.disclosure.includes("尚未完成三次独立运行")
      ) {
        fail(`${item.id}: 待采集案例不得携带或暗示真实回放`);
      }
      continue;
    }

    validateVerifiedEvidenceForTest(item);
  }
}
