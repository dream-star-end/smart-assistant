#!/usr/bin/env tsx
/**
 * v5 教程防漂移门禁。
 *
 * `check`（默认）只读：验证能力注册表、教程、真实入口标记、交互入口覆盖、媒体规格，
 * 并要求当前语义快照与仓库内 tutorial-sync.json 完全一致。
 *
 * `accept` 是显式维护动作：功能语义变化时，正常模式要求同步提高教程内容版本或媒体版本；
 * 仅入口 JSX 内部等价重构可用 `--source-only --ids <id,...> --note "..."` 接受，且入口
 * 身份（文件/组件/asChild/条件包裹）不得变；否则必须普通 tutorial-sync。审计写入 JSONL。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  PRODUCT_CAPABILITY_LIST,
  type ProductFeatureId,
} from "../packages/web-react/src/lib/productCapabilities.ts";
import { TUTORIAL_CASES } from "../packages/web-react/src/lib/tutorialCaseCatalog.ts";
import {
  TUTORIAL_CATALOG_SCHEMA,
  TUTORIAL_TOPICS,
} from "../packages/web-react/src/lib/tutorialCatalog.ts";
import { validateCaseCatalog } from "./lib/v5-tutorials/caseCatalog.ts";
import {
  accept,
  addedCapabilityIds,
  changedCaseIds,
  changedIds,
  readAndValidateHistory,
  retiredCapabilityIds,
  sourceOnlyPolicyErrors,
} from "./lib/v5-tutorials/historyAndSync.ts";
import {
  INTERACTIVE_COMPONENT_NAMES,
  collectMarkers,
  entryIdentityKey,
  isInteractiveJsxName,
  validateCatalog,
} from "./lib/v5-tutorials/markersAndCatalog.ts";
import {
  collectMedia,
  validateCaptureProvenance,
} from "./lib/v5-tutorials/mediaAndProvenance.ts";
import {
  type CapabilitySnapshot,
  type CaseSnapshot,
  MANIFEST_PATH,
  type TutorialCliArgs,
  type TutorialSnapshot,
  fail,
  sha256,
  stable,
} from "./lib/v5-tutorials/shared.ts";
import { validateVerifiedEvidenceForTest } from "./lib/v5-tutorials/verifiedEvidence.ts";

export {
  INTERACTIVE_COMPONENT_NAMES,
  entryIdentityKey,
  isInteractiveJsxName,
  sourceOnlyPolicyErrors,
  validateVerifiedEvidenceForTest,
};

function buildSnapshot(): TutorialSnapshot {
  const markers = collectMarkers();
  validateCatalog(markers);
  validateCaseCatalog();
  const media = collectMedia();
  validateCaptureProvenance(media);
  const capabilities: Record<string, CapabilitySnapshot> = {};
  const cases: Record<string, CaseSnapshot> = {};
  for (const feature of [...PRODUCT_CAPABILITY_LIST].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    const id = feature.id as ProductFeatureId;
    const topic = TUTORIAL_TOPICS[id];
    const markersForId = markers
      .filter((marker) => marker.id === id)
      .sort((a, b) =>
        `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`),
      );
    const markerSemantics = markersForId.map(
      (marker) => `${marker.file}\n${marker.semantic}`,
    );
    const markerIdentities = markersForId
      .map((marker) => marker.identity)
      .sort();
    const mediaItem = media[topic.media];
    const { contentVersion: _contentVersion, ...contentBody } = topic;
    capabilities[id] = {
      contentVersion: topic.contentVersion,
      // 版本号不计入正文哈希：只“空加版本”不能冒充教程已同步更新。
      contentHash: sha256(stable(contentBody)),
      // 标题、搜索别名、分类、CTA 目的地与权限都是教程语义，必须进入版本化快照。
      registryHash: sha256(stable(feature)),
      sourceHash: sha256(markerSemantics.join("\n---\n")),
      entryIdentityHash: sha256(markerIdentities.join("\n")),
      mediaKey: topic.media,
      mediaVersion: mediaItem.version,
      mediaHash: sha256(
        `${mediaItem.posterSha256}:${mediaItem.videoSha256}:${sha256(mediaItem.caption)}`,
      ),
    };
  }
  for (const item of [...TUTORIAL_CASES].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    const { contentVersion: _contentVersion, ...contentBody } = item;
    cases[item.id] = {
      contentVersion: item.contentVersion,
      // 案例正文、固定输入、来源、执行建议、验收和 replay 状态全部防漂移。
      contentHash: sha256(stable(contentBody)),
    };
  }
  return {
    schema: 1,
    catalogSchema: TUTORIAL_CATALOG_SCHEMA,
    capabilities,
    cases,
    media,
  };
}

function readManifest(): TutorialSnapshot | null {
  if (!existsSync(MANIFEST_PATH)) return null;
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as TutorialSnapshot;
}

function parseArgs(): TutorialCliArgs {
  const args = process.argv.slice(2);
  const command = args[0] === "accept" ? "accept" : "check";
  const sourceOnly = args.includes("--source-only");
  const bootstrap = args.includes("--bootstrap");
  const noteIndex = args.indexOf("--note");
  const note = noteIndex >= 0 ? (args[noteIndex + 1] ?? "").trim() : "";
  const retire = args
    .flatMap((arg, index) =>
      arg === "--retire" ? [args[index + 1] ?? ""] : [],
    )
    .map((id) => id.trim())
    .filter(Boolean);
  const ids = args
    .flatMap((arg, index) => {
      if (arg !== "--ids") return [];
      const value = args[index + 1] ?? "";
      if (!value || value.startsWith("--")) return [];
      return value.split(",");
    })
    .map((id) => id.trim())
    .filter(Boolean);
  return { command, sourceOnly, bootstrap, note, retire, ids };
}

function main(): void {
  const args = parseArgs();
  const snapshot = buildSnapshot();
  const manifest = readManifest();
  if (args.command === "accept") {
    accept(manifest, snapshot, args);
    return;
  }
  if (!manifest)
    fail(
      "缺少 packages/web-react/tutorial-sync.json；运行 tutorials:accept -- --bootstrap --note <说明>",
    );
  readAndValidateHistory(manifest);
  const expected = stable(manifest);
  const actual = stable(snapshot);
  if (expected !== actual) {
    const sourceChanged = changedIds(manifest, snapshot, "sourceHash");
    const registryChanged = changedIds(manifest, snapshot, "registryHash");
    const contentChanged = changedIds(manifest, snapshot, "contentHash");
    const mediaChanged = changedIds(manifest, snapshot, "mediaHash");
    const identityChanged = changedIds(manifest, snapshot, "entryIdentityHash");
    const added = addedCapabilityIds(manifest, snapshot);
    const retired = retiredCapabilityIds(manifest, snapshot);
    const caseChanged = changedCaseIds(manifest, snapshot);
    fail(
      [
        "教程同步快照已漂移，CI 不会自动改写文件。",
        `能力注册表变化: ${registryChanged.join(", ") || "无"}`,
        `功能源变化: ${sourceChanged.join(", ") || "无"}`,
        `入口身份变化: ${identityChanged.join(", ") || "无"}`,
        `教程正文变化: ${contentChanged.join(", ") || "无"}`,
        `教程媒体变化: ${mediaChanged.join(", ") || "无"}`,
        `场景案例变化: ${caseChanged.join(", ") || "无"}`,
        `新增能力: ${added.join(", ") || "无"}`,
        `待确认下线: ${retired.join(", ") || "无"}`,
        '确认教程同步后运行 npm run tutorials:accept -- --note "说明"。入口身份变化不可用 --source-only。',
      ].join("\n"),
    );
  }
  const totalBytes = Object.values(snapshot.media).reduce(
    (sum, item) => sum + item.posterBytes + item.videoBytes,
    0,
  );
  console.log(
    `check:tutorials OK · ${Object.keys(snapshot.capabilities).length} capabilities · ${TUTORIAL_CASES.length} real-world cases · ${Object.keys(snapshot.media).length} media pairs · ${totalBytes} B`,
  );
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
