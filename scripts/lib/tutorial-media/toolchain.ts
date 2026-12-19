import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
  CAPTURE_DIST,
  CHROME_FLAGS,
  HEIGHT,
  PRODUCT_HEIGHT,
  PROVENANCE_PATH,
  ROOT,
  WIDTH,
  pause,
  sha256,
} from "./types.ts";

export function commandPath(name: string): string | null {
  try {
    return (
      execFileSync("bash", ["-lc", `command -v ${name}`], {
        encoding: "utf8",
      }).trim() || null
    );
  } catch {
    return null;
  }
}

export function latestCacheBinary(
  product: "chromium" | "ffmpeg",
  suffix: string,
): string | null {
  const cache = join(homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return null;
  for (const entry of readdirSync(cache)
    .filter((name) => name.startsWith(`${product}-`))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    const candidate = join(cache, entry, suffix);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function chromePath(): string {
  const candidates = [
    process.env.TUTORIAL_CHROME,
    commandPath("google-chrome"),
    commandPath("chromium"),
    latestCacheBinary("chromium", "chrome-linux64/chrome"),
    latestCacheBinary("chromium", "chrome-linux/chrome"),
  ];
  const found = candidates.find(
    (value): value is string => !!value && existsSync(value),
  );
  if (!found)
    throw new Error("找不到 Chromium；请设置 TUTORIAL_CHROME=/path/to/chrome");
  return found;
}

export function ffmpegPath(): string {
  const candidates = [
    process.env.TUTORIAL_FFMPEG,
    commandPath("ffmpeg"),
    latestCacheBinary("ffmpeg", "ffmpeg-linux"),
  ];
  const found = candidates.find(
    (value): value is string => !!value && existsSync(value),
  );
  if (!found)
    throw new Error(
      "找不到 ffmpeg（需 libvpx）；请设置 TUTORIAL_FFMPEG=/path/to/ffmpeg",
    );
  return found;
}

export function playwright(): any {
  const require = createRequire(import.meta.url);
  for (const candidate of [
    process.env.PLAYWRIGHT_CORE_PATH,
    "playwright-core",
    "/usr/lib/node_modules/@playwright/mcp/node_modules/playwright-core",
    "/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright-core",
  ].filter(Boolean) as string[]) {
    try {
      return require(candidate);
    } catch {
      /* 尝试下一个受控位置。 */
    }
  }
  throw new Error("找不到 playwright-core；请设置 PLAYWRIGHT_CORE_PATH");
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("无法分配教程 preview 随机端口");
  const port = address.port;
  await new Promise<void>((resolvePromise, reject) =>
    server.close((error) => (error ? reject(error) : resolvePromise())),
  );
  return port;
}

export function runBuild(): void {
  rmSync(CAPTURE_DIST, { recursive: true, force: true });
  execFileSync(
    "npm",
    [
      "exec",
      "--workspace",
      "@openclaude/web-react",
      "--",
      "vite",
      "build",
      "--mode",
      "production",
      "--outDir",
      "dist-tutorial-capture",
    ],
    {
      cwd: ROOT,
      stdio: "inherit",
    },
  );
  const manifestPath = join(CAPTURE_DIST, ".vite/manifest.json");
  const indexPath = join(CAPTURE_DIST, "index.html");
  if (!existsSync(manifestPath) || !existsSync(indexPath))
    throw new Error("教程录制必须使用正式 main.tsx → App 的 production build");
  const manifestText = readFileSync(manifestPath, "utf8");
  if (
    /tutorialCapture|TutorialCaptureStudio|tutorial-capture/.test(manifestText)
  )
    throw new Error("production manifest 意外包含教程专用 UI 入口");
}

export async function startPreview(
  port: number,
): Promise<{ child: ChildProcess; output: () => string }> {
  const child = spawn(
    "npm",
    [
      "exec",
      "--workspace",
      "@openclaude/web-react",
      "--",
      "vite",
      "preview",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--strictPort",
      "--outDir",
      "dist-tutorial-capture",
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let logs = "";
  child.stdout?.on("data", (chunk) => (logs += String(chunk)));
  child.stderr?.on("data", (chunk) => (logs += String(chunk)));
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode != null)
      throw new Error(`教程 preview 启动失败：\n${logs}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/index.html`);
      if (response.ok) return { child, output: () => logs };
    } catch {
      // preview 尚未就绪。
    }
    await pause(100);
  }
  if (child.pid) process.kill(-child.pid, "SIGTERM");
  throw new Error(`教程 preview 启动超时：\n${logs}`);
}

export async function stopPreview(
  child: ChildProcess | null,
  port: number | null,
): Promise<void> {
  if (child?.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* 已退出 */
    }
    await Promise.race([once(child, "close").catch(() => []), pause(3000)]);
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
  if (port != null) {
    try {
      await fetch(`http://127.0.0.1:${port}/index.html`);
      throw new Error(`教程 preview 清理失败：端口 ${port} 仍可访问`);
    } catch (error) {
      if (error instanceof Error && error.message.includes("清理失败"))
        throw error;
    }
  }
}

export function scanPrivacy(label: string, text: string): void {
  const forbidden = [
    {
      name: "真实邮箱",
      re: /\b[A-Z0-9._%+-]+@(?!example\.invalid\b)[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
    },
    {
      name: "JWT/token",
      re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{16,}\b/,
    },
    { name: "生产域名", re: /(?:https?:\/\/)?(?:www\.)?claudeai\.chat\b/i },
    {
      name: "非回环 IP",
      re: /\b(?!(?:127\.0\.0\.1)\b)(?:\d{1,3}\.){3}\d{1,3}\b/,
    },
    {
      name: "主机路径",
      re: /\/(?:root|home\/(?!oai\/share\/tutorial-)|opt\/openclaude)\//,
    },
  ];
  for (const rule of forbidden) {
    const found = text.match(rule.re);
    if (found)
      throw new Error(`${label} 隐私扫描发现${rule.name}：${found[0]}`);
  }
}

export function fontPath(pattern: string): string {
  const fcMatch = commandPath("fc-match");
  if (!fcMatch) throw new Error("找不到 fc-match，无法锁定中文字体来源");
  const result = execFileSync(fcMatch, ["-f", "%{file}", pattern], {
    encoding: "utf8",
  }).trim();
  if (!result || !existsSync(result)) throw new Error(`找不到字体：${pattern}`);
  return result;
}

export function toolchainRecord(
  chrome: string,
  ffmpeg: string,
): Record<string, unknown> {
  const playwrightPackage =
    "/usr/lib/node_modules/@playwright/mcp/node_modules/playwright-core/package.json";
  if (!existsSync(playwrightPackage))
    throw new Error("无法读取受控 playwright-core package.json");
  const interFont = join(
    ROOT,
    "node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
  );
  if (!existsSync(interFont)) throw new Error("无法读取锁定的 Inter 字体");
  const cjkFont = fontPath("Noto Sans CJK SC");
  const ffmpegDetails = execFileSync(ffmpeg, ["-version"], {
    encoding: "utf8",
  });
  if (!/--enable-libvpx/.test(ffmpegDetails))
    throw new Error("ffmpeg 未启用 libvpx，不能生成 VP8 WebM");
  return {
    node: process.version,
    chrome: execFileSync(chrome, ["--version"], { encoding: "utf8" }).trim(),
    playwrightCore: JSON.parse(readFileSync(playwrightPackage, "utf8")).version,
    ffmpeg: ffmpegDetails.split("\n")[0],
    sharp: JSON.parse(
      readFileSync(join(ROOT, "node_modules/sharp/package.json"), "utf8"),
    ).version,
    fonts: {
      inter: {
        file: "node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
        sha256: sha256(readFileSync(interFont)),
      },
      cjk: {
        family: "Noto Sans CJK SC",
        file: cjkFont,
        sha256: sha256(readFileSync(cjkFont)),
      },
    },
    viewport: {
      product: `${WIDTH}x${PRODUCT_HEIGHT}`,
      final: `${WIDTH}x${HEIGHT}`,
      deviceScaleFactor: 1,
    },
    locale: "zh-CN",
    timezone: "Asia/Shanghai",
    colorScheme: "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
    chromeFlags: CHROME_FLAGS,
  };
}

export function assertToolchainApproved(
  toolchain: Record<string, unknown>,
  accept: boolean,
): void {
  if (!existsSync(PROVENANCE_PATH)) {
    if (!accept)
      throw new Error(
        "首次生成教程媒体必须显式传 --accept-toolchain 审批受控录制工具链",
      );
    return;
  }
  const previous = JSON.parse(readFileSync(PROVENANCE_PATH, "utf8"));
  const changed =
    JSON.stringify(previous.toolchain) !== JSON.stringify(toolchain);
  if (changed && !accept)
    throw new Error(
      "教程录制工具链已变化；核对 Chromium/Playwright/ffmpeg/字体后传 --accept-toolchain",
    );
}

export function sourceTreeHash(): string {
  const diff = execFileSync(
    "git",
    [
      "diff",
      "--binary",
      "HEAD",
      "--",
      "packages/web-react/src",
      "packages/web-react/vite.config.ts",
      "scripts/generate-v5-tutorial-media.ts",
      "scripts/lib/tutorial-media",
      "scripts/check-v5-tutorials.ts",
      "scripts/lib/v5-tutorials",
    ],
    { cwd: ROOT },
  );
  return sha256(diff);
}
