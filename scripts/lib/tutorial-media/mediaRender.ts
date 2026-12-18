import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import sharp from "sharp";
import {
  type CaptureStage,
  FOOTER_HEIGHT,
  FPS,
  HEIGHT,
  PREVIEW_VIEWPORT,
  PRODUCT_HEIGHT,
  type ScenarioResult,
  VIDEO_FRAMES,
  WIDTH,
  sha256,
  xmlEscape,
} from "./types.ts";

export async function productDHash(input: Buffer): Promise<string> {
  const { data } = await sharp(input)
    .resize(17, 16, { fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let bits = 0n;
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      bits =
        (bits << 1n) | (data[y * 17 + x]! > data[y * 17 + x + 1]! ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(64, "0");
}

export async function composeFrame(
  stageItem: CaptureStage,
  caption: string,
  index: number,
  total: number,
): Promise<Buffer> {
  const footer =
    Buffer.from(`<svg width="${WIDTH}" height="${FOOTER_HEIGHT}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#10131a"/>
    <text x="18" y="25" fill="#f5f7fb" font-size="14" font-family="Inter, Noto Sans CJK SC, sans-serif" font-weight="600">${xmlEscape(stageItem.label)}</text>
    <text x="${WIDTH - 18}" y="25" text-anchor="end" fill="#9aa4b5" font-size="12" font-family="Inter, Noto Sans CJK SC, sans-serif">${index + 1}/${total} · ${xmlEscape(caption)}</text>
  </svg>`);
  return (
    sharp({
      create: {
        width: WIDTH,
        height: HEIGHT,
        channels: 4,
        background: "#10131a",
      },
    })
      .composite([
        { input: stageItem.product, left: 0, top: 0 },
        { input: footer, left: 0, top: PRODUCT_HEIGHT },
      ])
      // Playwright 自带的受控 ffmpeg 仅编译了 mjpeg 输入解码器；JPEG 质量固定以保持重跑稳定。
      .jpeg({ quality: 91, chromaSubsampling: "4:2:0" })
      .toBuffer()
  );
}

export async function encodeVideo(
  path: string,
  frames: Buffer[],
  ffmpeg: string,
): Promise<void> {
  const child = spawn(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-framerate",
      String(FPS),
      "-vcodec",
      "mjpeg",
      "-i",
      "pipe:0",
      "-an",
      "-c:v",
      "libvpx",
      "-deadline",
      "good",
      "-cpu-used",
      "2",
      "-crf",
      "35",
      "-b:v",
      "260k",
      "-pix_fmt",
      "yuv420p",
      "-bitexact",
      "-map_metadata",
      "-1",
      "-metadata",
      "creation_time=1970-01-01T00:00:00Z",
      "-y",
      path,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  let error = "";
  child.stderr?.on("data", (chunk) => (error += String(chunk)));
  for (const frame of frames) {
    if (!child.stdin!.write(frame)) await once(child.stdin!, "drain");
  }
  child.stdin!.end();
  const [code] = (await once(child, "close")) as [number];
  if (code !== 0)
    throw new Error(`ffmpeg 生成 ${basename(path)} 失败：${error}`);
}

export async function renderMedia(
  result: ScenarioResult,
  outputDir: string,
  ffmpeg: string,
) {
  // “真实工作区已就绪”只用于来源审计，不占用成片时长；每章从自己的首个操作画面开始，
  // 避免所有视频都以同一张工作区基线开场，造成用户看到的“章节重复”。
  const videoStages = result.stages.slice(1);
  if (videoStages.length < 2)
    throw new Error(`${result.featureId} 至少需要两个章节专属操作阶段`);
  const frames: Buffer[] = [];
  for (let index = 0; index < VIDEO_FRAMES; index += 1) {
    const stageIndex = Math.min(
      videoStages.length - 1,
      Math.floor((index * videoStages.length) / VIDEO_FRAMES),
    );
    frames.push(
      await composeFrame(
        videoStages[stageIndex]!,
        result.caption,
        stageIndex,
        videoStages.length,
      ),
    );
  }
  const posterPath = join(outputDir, `${result.featureId}.webp`);
  const videoPath = join(outputDir, `${result.featureId}.webm`);
  await sharp(frames.at(-1)!)
    .webp({ quality: 72, effort: 6 })
    .toFile(posterPath);
  await encodeVideo(videoPath, frames, ffmpeg);
  return {
    poster: {
      sha256: sha256(readFileSync(posterPath)),
      bytes: statSync(posterPath).size,
    },
    video: {
      sha256: sha256(readFileSync(videoPath)),
      bytes: statSync(videoPath).size,
    },
  };
}

export async function createTutorialFixtureImages(): Promise<{
  imagePng: Buffer;
  previewJpeg: Buffer;
}> {
  const imagePng = await sharp({
    create: { width: 720, height: 420, channels: 4, background: "#d9e5ff" },
  })
    .composite([
      {
        input: Buffer.from(
          '<svg width="720" height="420" xmlns="http://www.w3.org/2000/svg"><rect width="720" height="420" fill="#eaf0ff"/><circle cx="560" cy="110" r="130" fill="#9eb8ff"/><path d="M0 330 L190 180 L330 300 L470 190 L720 365 L720 420 L0 420Z" fill="#4f6ca8"/><text x="38" y="68" font-family="Noto Sans CJK SC" font-size="28" font-weight="700" fill="#182442">Aurora 发布会主视觉</text><text x="40" y="102" font-family="Noto Sans CJK SC" font-size="17" fill="#4e5c77">脱敏教程素材 · 可进入真实图片编辑器</text></svg>',
        ),
      },
    ])
    .png()
    .toBuffer();
  const previewJpeg = await sharp({
    create: {
      width: PREVIEW_VIEWPORT.width,
      height: PREVIEW_VIEWPORT.height,
      channels: 4,
      background: "#f6f8fc",
    },
  })
    .composite([
      {
        input: Buffer.from(`<svg width="1280" height="800" xmlns="http://www.w3.org/2000/svg">
        <rect width="1280" height="800" fill="#f7f9fd"/>
        <rect width="1280" height="74" fill="#ffffff"/>
        <circle cx="58" cy="37" r="20" fill="#3157d5"/>
        <text x="92" y="45" font-family="Noto Sans CJK SC" font-size="24" font-weight="700" fill="#172033">Aurora Project</text>
        <text x="835" y="44" font-family="Noto Sans CJK SC" font-size="17" fill="#59657a">工作台　项目　数据</text>
        <rect x="1125" y="20" width="108" height="36" rx="18" fill="#edf1fb"/>
        <text x="1179" y="44" text-anchor="middle" font-family="Noto Sans CJK SC" font-size="15" fill="#3157d5">教程账号</text>
        <rect x="54" y="120" width="1172" height="620" rx="30" fill="#e9efff"/>
        <circle cx="1080" cy="222" r="176" fill="#b9c9ff" opacity="0.8"/>
        <circle cx="1000" cy="356" r="112" fill="#718de8" opacity="0.48"/>
        <rect x="96" y="165" width="180" height="34" rx="17" fill="#dbe4ff"/>
        <text x="186" y="188" text-anchor="middle" font-family="Noto Sans CJK SC" font-size="15" font-weight="600" fill="#3157d5">本周项目进展</text>
        <text x="96" y="292" font-family="Noto Sans CJK SC" font-size="58" font-weight="800" fill="#172033">把复杂协作，</text>
        <text x="96" y="364" font-family="Noto Sans CJK SC" font-size="58" font-weight="800" fill="#3157d5">变成清晰行动。</text>
        <text x="98" y="430" font-family="Noto Sans CJK SC" font-size="21" fill="#59657a">统一查看里程碑、成员进度与关键数据，</text>
        <text x="98" y="466" font-family="Noto Sans CJK SC" font-size="21" fill="#59657a">让团队始终围绕同一个目标推进。</text>
        <rect x="120" y="570" width="230" height="64" rx="16" fill="#3157d5"/>
        <text x="235" y="611" text-anchor="middle" font-family="Noto Sans CJK SC" font-size="21" font-weight="700" fill="#ffffff">开始体验</text>
        <rect x="376" y="570" width="180" height="64" rx="16" fill="#ffffff" stroke="#cbd5eb" stroke-width="2"/>
        <text x="466" y="611" text-anchor="middle" font-family="Noto Sans CJK SC" font-size="20" font-weight="600" fill="#43506a">查看数据</text>
        <rect x="754" y="496" width="408" height="190" rx="24" fill="#ffffff" opacity="0.92"/>
        <text x="792" y="544" font-family="Noto Sans CJK SC" font-size="16" fill="#6c7890">本周完成率</text>
        <text x="792" y="605" font-family="Inter" font-size="48" font-weight="700" fill="#172033">86%</text>
        <rect x="792" y="635" width="320" height="12" rx="6" fill="#e5eaf4"/>
        <rect x="792" y="635" width="275" height="12" rx="6" fill="#4f72df"/>
      </svg>`),
      },
    ])
    .jpeg({ quality: 88, chromaSubsampling: "4:2:0" })
    .toBuffer();
  return { imagePng, previewJpeg };
}
