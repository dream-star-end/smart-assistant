/**
 * Binary WebP/WebM tutorial media checks and capture provenance verification
 * for `scripts/check-v5-tutorials.ts`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ProductFeatureId } from "../../../packages/web-react/src/lib/productCapabilities.ts";
import {
  TUTORIAL_MEDIA,
  type TutorialMediaKey,
} from "../../../packages/web-react/src/lib/tutorialCatalog.ts";
import {
  CAPTURE_PROVENANCE_PATH,
  type CaptureProvenance,
  FEATURE_IDS,
  MAX_DURATION_SECONDS,
  MAX_MEDIA_PAIR_BYTES,
  MAX_TOTAL_MEDIA_BYTES,
  MIN_DURATION_SECONDS,
  type MediaSnapshot,
  REQUIRED_HEIGHT,
  REQUIRED_WIDTH,
  ROOT,
  SRC_ROOT,
  WEB_ROOT,
  fail,
  sha256,
  stable,
} from "./shared.ts";

function webPublicPath(urlPath: string): string {
  if (!urlPath.startsWith("/tutorials/"))
    fail(`教程媒体必须是本地 /tutorials/ 路径：${urlPath}`);
  return join(WEB_ROOT, "public", urlPath.slice(1));
}

function webpDimensions(buffer: Buffer): { width: number; height: number } {
  if (
    buffer.length < 30 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WEBP"
  ) {
    fail("海报不是有效 WebP 文件");
  }
  const kind = buffer.toString("ascii", 12, 16);
  if (kind === "VP8X") {
    return {
      width: 1 + buffer.readUIntLE(24, 3),
      height: 1 + buffer.readUIntLE(27, 3),
    };
  }
  if (kind === "VP8 ") {
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a)
      fail("WebP VP8 帧头无效");
    return {
      width: buffer.readUInt16LE(26) & 0x3fff,
      height: buffer.readUInt16LE(28) & 0x3fff,
    };
  }
  if (kind === "VP8L") {
    const bits = buffer.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  fail(`不支持的 WebP 编码块：${kind}`);
}

function readVint(
  buffer: Buffer,
  offset: number,
): { length: number; value: number } | null {
  const first = buffer[offset];
  if (first == null || first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || offset + length > buffer.length) return null;
  let value = first & (mask - 1);
  for (let i = 1; i < length; i += 1) value = value * 256 + buffer[offset + i];
  return { length, value };
}

function ebmlPayload(buffer: Buffer, id: readonly number[]): Buffer | null {
  const needle = Buffer.from(id);
  let offset = 0;
  while ((offset = buffer.indexOf(needle, offset)) >= 0) {
    const size = readVint(buffer, offset + needle.length);
    if (size && size.value >= 0 && size.value <= 16) {
      const start = offset + needle.length + size.length;
      if (start + size.value <= buffer.length)
        return buffer.subarray(start, start + size.value);
    }
    offset += 1;
  }
  return null;
}

function unsigned(payload: Buffer | null, label: string): number {
  if (!payload || payload.length === 0 || payload.length > 6)
    fail(`WebM 缺少 ${label}`);
  let value = 0;
  for (const byte of payload) value = value * 256 + byte;
  return value;
}

function webmMetadata(buffer: Buffer): {
  width: number;
  height: number;
  durationSeconds: number;
} {
  if (
    buffer.length < 64 ||
    !buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
  ) {
    fail("视频不是有效 WebM/EBML 文件");
  }
  if (
    !buffer.includes(Buffer.from("webm")) ||
    !buffer.includes(Buffer.from("V_VP8"))
  ) {
    fail("教程视频必须使用 WebM VP8 编码");
  }
  const width = unsigned(ebmlPayload(buffer, [0xb0]), "PixelWidth");
  const height = unsigned(ebmlPayload(buffer, [0xba]), "PixelHeight");
  const durationPayload = ebmlPayload(buffer, [0x44, 0x89]);
  if (
    !durationPayload ||
    (durationPayload.length !== 4 && durationPayload.length !== 8)
  ) {
    fail("WebM 缺少可解析 Duration");
  }
  const durationTicks =
    durationPayload.length === 4
      ? durationPayload.readFloatBE(0)
      : durationPayload.readDoubleBE(0);
  const scalePayload = ebmlPayload(buffer, [0x2a, 0xd7, 0xb1]);
  const timecodeScale = scalePayload
    ? unsigned(scalePayload, "TimecodeScale")
    : 1_000_000;
  return {
    width,
    height,
    durationSeconds: (durationTicks * timecodeScale) / 1_000_000_000,
  };
}

export function collectMedia(): Record<TutorialMediaKey, MediaSnapshot> {
  const result = {} as Record<TutorialMediaKey, MediaSnapshot>;
  let totalBytes = 0;
  const posterHashes = new Map<string, string>();
  const videoHashes = new Map<string, string>();
  for (const key of Object.keys(TUTORIAL_MEDIA).sort() as TutorialMediaKey[]) {
    const item = TUTORIAL_MEDIA[key];
    const posterPath = webPublicPath(item.poster);
    const videoPath = webPublicPath(item.video);
    if (!existsSync(posterPath) || !existsSync(videoPath))
      fail(`${key}: 缺少海报或视频文件`);
    const poster = readFileSync(posterPath);
    const video = readFileSync(videoPath);
    const posterMeta = webpDimensions(poster);
    const videoMeta = webmMetadata(video);
    const pairBytes = poster.length + video.length;
    const posterHash = sha256(poster);
    const videoHash = sha256(video);
    const posterDuplicate = posterHashes.get(posterHash);
    const videoDuplicate = videoHashes.get(videoHash);
    if (posterDuplicate) fail(`${key}: 海报与 ${posterDuplicate} 完全重复`);
    if (videoDuplicate) fail(`${key}: 视频与 ${videoDuplicate} 完全重复`);
    posterHashes.set(posterHash, key);
    videoHashes.set(videoHash, key);
    totalBytes += pairBytes;
    if (pairBytes > MAX_MEDIA_PAIR_BYTES)
      fail(`${key}: 媒体对 ${pairBytes} B 超过 ${MAX_MEDIA_PAIR_BYTES} B`);
    if (
      posterMeta.width !== REQUIRED_WIDTH ||
      posterMeta.height !== REQUIRED_HEIGHT
    ) {
      fail(
        `${key}: 海报必须为 ${REQUIRED_WIDTH}x${REQUIRED_HEIGHT}，实际 ${posterMeta.width}x${posterMeta.height}`,
      );
    }
    if (
      videoMeta.width !== REQUIRED_WIDTH ||
      videoMeta.height !== REQUIRED_HEIGHT
    ) {
      fail(
        `${key}: 视频必须为 ${REQUIRED_WIDTH}x${REQUIRED_HEIGHT}，实际 ${videoMeta.width}x${videoMeta.height}`,
      );
    }
    if (
      videoMeta.durationSeconds < MIN_DURATION_SECONDS ||
      videoMeta.durationSeconds > MAX_DURATION_SECONDS
    ) {
      fail(
        `${key}: 视频时长 ${videoMeta.durationSeconds.toFixed(3)} s 不在 ${MIN_DURATION_SECONDS}–${MAX_DURATION_SECONDS} s`,
      );
    }
    result[key] = {
      version: item.version,
      poster: item.poster,
      video: item.video,
      caption: item.caption,
      posterSha256: posterHash,
      videoSha256: videoHash,
      posterBytes: poster.length,
      videoBytes: video.length,
      width: videoMeta.width,
      height: videoMeta.height,
      durationSeconds: Number(videoMeta.durationSeconds.toFixed(3)),
      codec: "VP8",
    };
  }
  if (totalBytes > MAX_TOTAL_MEDIA_BYTES) {
    fail(`教程媒体总量 ${totalBytes} B 超过 ${MAX_TOTAL_MEDIA_BYTES} B`);
  }
  return result;
}

function hamming256(a: string, b: string): number {
  if (!/^[a-f0-9]{64}$/.test(a) || !/^[a-f0-9]{64}$/.test(b))
    fail("provenance dHash 必须是 256-bit 十六进制");
  let value = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let count = 0;
  while (value > 0n) {
    count += Number(value & 1n);
    value >>= 1n;
  }
  return count;
}

export function validateCaptureProvenance(
  media: Record<TutorialMediaKey, MediaSnapshot>,
): void {
  if (!existsSync(CAPTURE_PROVENANCE_PATH))
    fail("缺少 tutorial-capture-provenance.json 真实录制来源证明");
  let provenance: CaptureProvenance;
  try {
    provenance = JSON.parse(
      readFileSync(CAPTURE_PROVENANCE_PATH, "utf8"),
    ) as CaptureProvenance;
  } catch {
    fail("tutorial-capture-provenance.json 不是有效 JSON");
  }
  if (
    provenance.schema !== 1 ||
    provenance.pipelineVersion < 2 ||
    provenance.productionEntry !== "index.html -> src/main.tsx -> App" ||
    provenance.fixtureBoundary !==
      "HTTP / WebSocket / browser capabilities only" ||
    !provenance.networkPolicy.includes("all external requests fail") ||
    !/^[a-f0-9]{40}$/.test(provenance.sourceCommit) ||
    !/^[a-f0-9]{64}$/.test(provenance.sourceTreeHash) ||
    !Number.isFinite(Date.parse(provenance.generatedAt)) ||
    !provenance.toolchain ||
    typeof provenance.toolchain !== "object"
  ) {
    fail(
      "tutorial-capture-provenance.json 的生产入口、网络边界或工具链字段无效",
    );
  }
  const ids = [...FEATURE_IDS].sort();
  const scenarioIds = Object.keys(provenance.scenarios ?? {}).sort();
  if (stable(ids) !== stable(scenarioIds))
    fail(`provenance 必须覆盖且仅覆盖全部 ${FEATURE_IDS.size} 个能力`);

  const finalHashes = new Map<ProductFeatureId, string>();
  const stageSignatures = new Map<string, string>();
  const operationalStageHashes = new Map<string, string>();
  const actionSignatures = new Map<string, string>();
  for (const id of ids as ProductFeatureId[]) {
    const scenario = provenance.scenarios[id];
    const snapshot = media[id];
    if (
      !scenario ||
      scenario.mediaVersion !== TUTORIAL_MEDIA[id].version ||
      scenario.caption !== TUTORIAL_MEDIA[id].caption
    ) {
      fail(`${id}: provenance 版本或说明与教程目录不一致`);
    }
    if (
      scenario.poster.sha256 !== snapshot.posterSha256 ||
      scenario.poster.bytes !== snapshot.posterBytes ||
      scenario.video.sha256 !== snapshot.videoSha256 ||
      scenario.video.bytes !== snapshot.videoBytes
    ) {
      fail(`${id}: provenance 媒体哈希/大小与实际文件不一致`);
    }
    if (!Array.isArray(scenario.stages) || scenario.stages.length < 2)
      fail(`${id}: 至少需要两个真实界面录制阶段`);
    if (!Array.isArray(scenario.actions) || scenario.actions.length < 1)
      fail(`${id}: 缺少真实控件动作轨迹`);
    if (!Array.isArray(scenario.assertions) || scenario.assertions.length < 1)
      fail(`${id}: 缺少场景结果断言`);
    for (const [index, stage] of scenario.stages.entries()) {
      if (!stage.label?.trim() || !/^[a-f0-9]{64}$/.test(stage.dHash))
        fail(`${id}: 阶段标签或 dHash 无效`);
      if (index > 0) {
        const duplicate = operationalStageHashes.get(stage.dHash);
        if (duplicate)
          fail(`${id}: 操作画面“${stage.label}”与 ${duplicate} 完全重复`);
        operationalStageHashes.set(
          stage.dHash,
          `${id} 的操作画面“${stage.label}”`,
        );
      }
    }
    for (const action of scenario.actions) {
      if (
        !action.step?.trim() ||
        !action.selector?.trim() ||
        !action.tag?.trim() ||
        !action.label?.trim() ||
        action.expectedFeatureId !== id ||
        action.matchedFeatureId !== id ||
        !action.matchedControl ||
        !Array.isArray(action.activeTabs) ||
        !Array.isArray(action.assertions) ||
        action.assertions.length < 2
      ) {
        fail(`${id}: 动作轨迹没有证明 selector 命中了对应真实功能/控件祖先`);
      }
    }
    const finalHash = scenario.stages.at(-1)!.dHash;
    finalHashes.set(id, finalHash);
    const stageSignature = scenario.stages
      .map((stage) => `${stage.label}:${stage.dHash}`)
      .join("|");
    const stageDuplicate = stageSignatures.get(stageSignature);
    if (stageDuplicate) fail(`${id}: 阶段序列与 ${stageDuplicate} 完全重复`);
    stageSignatures.set(stageSignature, id);
    const actionSignature = scenario.actions
      .map((action) => `${action.selector}:${action.step}`)
      .join("|");
    const actionDuplicate = actionSignatures.get(actionSignature);
    if (actionDuplicate) fail(`${id}: 动作轨迹与 ${actionDuplicate} 完全重复`);
    actionSignatures.set(actionSignature, id);
  }

  const nearDuplicates: string[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const left = ids[i] as ProductFeatureId;
      const right = ids[j] as ProductFeatureId;
      const distance = hamming256(
        finalHashes.get(left)!,
        finalHashes.get(right)!,
      );
      if (distance < 12)
        nearDuplicates.push(`${left} ↔ ${right}（dHash 距离 ${distance}）`);
    }
  }
  if (nearDuplicates.length)
    fail(`教程最终产品画面疑似感知重复：\n- ${nearDuplicates.join("\n- ")}`);

  const raw = readFileSync(CAPTURE_PROVENANCE_PATH, "utf8");
  if (
    /claudeai\.chat|\beyJ[A-Za-z0-9_-]{20,}\.|\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{16,}/i.test(
      raw,
    )
  ) {
    fail("provenance 含生产域名或疑似密钥/JWT");
  }
  for (const retired of [
    join(WEB_ROOT, "tutorial-capture.html"),
    join(SRC_ROOT, "tutorialCapture.tsx"),
    join(SRC_ROOT, "components/tutorial/TutorialCaptureStudio.tsx"),
  ]) {
    if (existsSync(retired))
      fail(`真实录制不得保留教程专用伪 UI：${relative(ROOT, retired)}`);
  }
  const viteConfig = readFileSync(join(WEB_ROOT, "vite.config.ts"), "utf8");
  if (
    /tutorial-capture|tutorialCapture|TutorialCaptureStudio/.test(viteConfig)
  ) {
    fail("正式 Vite 配置不得保留教程专用入口");
  }
}
