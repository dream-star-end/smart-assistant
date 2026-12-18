#!/usr/bin/env tsx
/**
 * 从正式生产入口 main.tsx → App 自动操作真实 v5 UI，为每个稳定能力生成独立教程媒体。
 * fixture 只存在于 HTTP / WebSocket / 浏览器能力边界，禁止替换或伪造产品 DOM。
 */
import { type ChildProcess, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import type { ProductFeatureId } from "../packages/web-react/src/lib/productCapabilities.ts";
import { TUTORIAL_MEDIA } from "../packages/web-react/src/lib/tutorialCatalog.ts";
import {
  SCENARIOS,
  browserInitScript,
  captureScenario,
} from "./lib/tutorial-media/captureRunner.ts";
import { chatReply } from "./lib/tutorial-media/fixtureData.ts";
import { fixtureFor } from "./lib/tutorial-media/fixturesDomain.ts";
import {
  composeFrame,
  createTutorialFixtureImages,
  encodeVideo,
  productDHash,
  renderMedia,
} from "./lib/tutorial-media/mediaRender.ts";
import {
  assertToolchainApproved,
  chromePath,
  ffmpegPath,
  freePort,
  playwright,
  runBuild,
  scanPrivacy,
  sourceTreeHash,
  startPreview,
  stopPreview,
  toolchainRecord,
} from "./lib/tutorial-media/toolchain.ts";
import {
  CAPTURE_DIST,
  CHROME_FLAGS,
  FEATURE_IDS,
  FIXED_NOW,
  OUTPUT,
  PIPELINE_VERSION,
  PROVENANCE_PATH,
  ROOT,
  WEB_ROOT,
} from "./lib/tutorial-media/types.ts";

export {
  SCENARIOS,
  browserInitScript,
  captureScenario,
  chatReply,
  composeFrame,
  createTutorialFixtureImages,
  encodeVideo,
  fixtureFor,
  productDHash,
  renderMedia,
  scanPrivacy,
  sourceTreeHash,
};
export type {
  ActionTrace,
  CaptureStage,
  CollabFixtureRow,
  CollabFixtureState,
  FixtureResponse,
  ScenarioContext,
  ScenarioDefinition,
  ScenarioResult,
  SentSessionRecord,
} from "./lib/tutorial-media/types.ts";

export async function main(): Promise<void> {
  const acceptToolchain = process.argv.includes("--accept-toolchain");
  const onlyArg = process.argv.find((arg) => arg.startsWith("--only="));
  const onlyIds = onlyArg
    ? onlyArg
        .slice("--only=".length)
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : null;
  if (onlyIds) {
    const unknown = onlyIds.filter(
      (id) => !FEATURE_IDS.includes(id as ProductFeatureId),
    );
    if (unknown.length)
      throw new Error(`--only 含未登记能力：${unknown.join(", ")}`);
  }
  if (
    SCENARIOS.length !== FEATURE_IDS.length ||
    new Set(SCENARIOS.map((item) => item.featureId)).size !==
      FEATURE_IDS.length ||
    FEATURE_IDS.some((id) => !SCENARIOS.some((item) => item.featureId === id))
  ) {
    throw new Error(
      `${FEATURE_IDS.length} 个产品能力与录制场景必须严格一一对应`,
    );
  }
  if (
    Object.keys(TUTORIAL_MEDIA).length !== FEATURE_IDS.length ||
    FEATURE_IDS.some((id) => !TUTORIAL_MEDIA[id])
  )
    throw new Error("教程媒体目录与产品能力不一一对应");

  const chrome = chromePath();
  const ffmpeg = ffmpegPath();
  const toolchain = toolchainRecord(chrome, ffmpeg);
  assertToolchainApproved(toolchain, acceptToolchain);
  const tempOutput = join(WEB_ROOT, `.tutorial-media-${process.pid}`);
  rmSync(tempOutput, { recursive: true, force: true });
  mkdirSync(tempOutput, { recursive: true });
  let preview: ChildProcess | null = null;
  let port: number | null = null;
  let browser: any = null;
  try {
    runBuild();
    port = await freePort();
    const started = await startPreview(port);
    preview = started.child;
    const { chromium } = playwright();
    browser = await chromium.launch({
      headless: true,
      executablePath: chrome,
      args: [...CHROME_FLAGS],
    });
    const { imagePng, previewJpeg } = await createTutorialFixtureImages();

    const scenarioRecords: Record<string, unknown> = {};
    const exactPosters = new Set<string>();
    const exactVideos = new Set<string>();
    const exactOperationalStages = new Map<string, string>();
    const scenarioErrors: string[] = [];
    const runList = onlyIds
      ? SCENARIOS.filter((item) => onlyIds.includes(item.featureId))
      : SCENARIOS;
    if (onlyIds && runList.length !== onlyIds.length) {
      throw new Error(
        `--only 与场景定义不一致：${onlyIds.filter((id) => !runList.some((item) => item.featureId === id)).join(", ")}`,
      );
    }
    for (const definition of runList) {
      process.stdout.write(`录制 ${definition.featureId} ... `);
      try {
        const result = await captureScenario(
          browser,
          `http://127.0.0.1:${port}`,
          definition,
          imagePng,
          previewJpeg,
        );
        scanPrivacy(`${definition.featureId} 页面`, result.bodyText);
        scanPrivacy(
          `${definition.featureId} 轨迹`,
          JSON.stringify({
            actions: result.actions,
            assertions: result.assertions,
            caption: result.caption,
          }),
        );
        for (const item of result.stages.slice(1)) {
          const owner = exactOperationalStages.get(item.dHash);
          if (owner)
            throw new Error(
              `${definition.featureId} 的操作画面“${item.label}”与 ${owner} 完全重复`,
            );
          exactOperationalStages.set(
            item.dHash,
            `${definition.featureId} 的操作画面“${item.label}”`,
          );
        }
        const files = await renderMedia(result, tempOutput, ffmpeg);
        if (
          exactPosters.has(files.poster.sha256) ||
          exactVideos.has(files.video.sha256)
        )
          throw new Error(
            `${definition.featureId} 与其他章节生成了完全重复的媒体`,
          );
        exactPosters.add(files.poster.sha256);
        exactVideos.add(files.video.sha256);
        scenarioRecords[definition.featureId] = {
          mediaVersion: TUTORIAL_MEDIA[definition.featureId].version,
          caption: result.caption,
          stages: result.stages.map((item) => ({
            label: item.label,
            dHash: item.dHash,
          })),
          actions: result.actions,
          assertions: result.assertions,
          poster: files.poster,
          video: files.video,
        };
        process.stdout.write("完成\n");
      } catch (error) {
        const message =
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error);
        scenarioErrors.push(`${definition.featureId}: ${message}`);
        process.stdout.write("失败（继续审计其余场景）\n");
      }
    }
    if (scenarioErrors.length)
      throw new Error(
        `教程录制有 ${scenarioErrors.length} 个场景失败：\n\n${scenarioErrors.join("\n\n")}`,
      );

    const previousProvenance = existsSync(PROVENANCE_PATH)
      ? (JSON.parse(readFileSync(PROVENANCE_PATH, "utf8")) as {
          scenarios?: Record<string, unknown>;
          toolchain?: Record<string, unknown>;
          generatedAt?: string;
        })
      : null;
    const provenance = {
      schema: 1,
      pipelineVersion: PIPELINE_VERSION,
      generatedAt: FIXED_NOW,
      sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: ROOT,
        encoding: "utf8",
      }).trim(),
      sourceTreeHash: sourceTreeHash(),
      productionEntry: "index.html -> src/main.tsx -> App",
      fixtureBoundary: "HTTP / WebSocket / browser capabilities only",
      networkPolicy:
        "local static + explicit fixtures; unknown local and all external requests fail",
      toolchain,
      ...(onlyIds
        ? {
            incremental: {
              at: new Date().toISOString(),
              featureIds: onlyIds,
              previousGeneratedAt: previousProvenance?.generatedAt ?? null,
            },
          }
        : {}),
      scenarios: onlyIds
        ? {
            ...(previousProvenance?.scenarios ?? {}),
            ...scenarioRecords,
          }
        : scenarioRecords,
    };
    scanPrivacy("provenance", JSON.stringify(provenance));
    if (!onlyIds) {
      for (const name of readdirSync(OUTPUT)) {
        if (/\.(?:webp|webm)$/.test(name)) rmSync(join(OUTPUT, name));
      }
    }
    mkdirSync(OUTPUT, { recursive: true });
    for (const name of readdirSync(tempOutput))
      renameSync(join(tempOutput, name), join(OUTPUT, name));
    writeFileSync(PROVENANCE_PATH, `${JSON.stringify(provenance, null, 2)}\n`);
    const generatedCount = Object.keys(scenarioRecords).length;
    console.log(
      onlyIds
        ? `已增量录制 ${generatedCount} 组教程媒体（--only=${onlyIds.join(",")}），未覆盖其余章节文件。`
        : `已从正式 v5 App 生成 ${FEATURE_IDS.length} 组独立教程媒体（${FEATURE_IDS.length * 2} 个文件）。`,
    );
  } finally {
    // best-effort: 浏览器进程在异常退出后可能已断开，忽略关闭报错以继续清理预览进程与临时目录。
    await browser?.close().catch(() => {});
    await stopPreview(preview, port);
    rmSync(CAPTURE_DIST, { recursive: true, force: true });
    rmSync(tempOutput, { recursive: true, force: true });
  }
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolved = resolve(entry);
    if (import.meta.url === pathToFileURL(resolved).href) return true;
    return import.meta.url === pathToFileURL(realpathSync(resolved)).href;
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
