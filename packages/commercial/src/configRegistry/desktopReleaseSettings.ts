/** Public desktop release metadata only. URL-to-site binding and tag checks
 * are request policy, not configuration, and stay in the HTTP handler. */
import { readFile } from "node:fs/promises";

const DEFAULT_RELEASE_VERSION = "0.5.0";
const DEFAULT_GITHUB_REPO = "dream-star-end/smart-assistant";
const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]{1,64}$/;
const SAFE_GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SHA512_B64_RE = /^[A-Za-z0-9+/=]{64,128}$/;

function parseSafeHttpUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol === "https:") return u.toString();
    if (
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1")
    ) {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function parseSafeVersion(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  return SAFE_VERSION_RE.test(trimmed) ? trimmed : DEFAULT_RELEASE_VERSION;
}

function parseSafeRepo(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  return SAFE_GITHUB_REPO_RE.test(trimmed) ? trimmed : DEFAULT_GITHUB_REPO;
}

function parseSha256(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  return SHA256_HEX_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function parseSha512(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  return SHA512_B64_RE.test(trimmed) ? trimmed : null;
}

function parsePositiveInt(raw: string | undefined): number | null {
  const trimmed = (raw ?? "").trim();
  if (!/^[1-9][0-9]{0,14}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseIsoTimestamp(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function isTruthyFlag(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/**
 * Capture the request's env reference before rate limiting. Reading settings
 * remains lazy, including the updater-only checksum (not used by JSON).
 */
export function createDesktopReleaseSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    readManifest() {
      const winUrl = env.OC_DESKTOP_WIN_DOWNLOAD_URL;
      return {
        version: parseSafeVersion(env.OC_DESKTOP_RELEASE_VERSION),
        repo: parseSafeRepo(env.OC_DESKTOP_GITHUB_REPO),
        publicHost: env.OC_DESKTOP_PUBLIC_HOST,
        baseUrl: env.COMMERCIAL_BASE_URL,
        notes: (env.OC_DESKTOP_RELEASE_NOTES ?? "").trim().slice(0, 2000),
        publishedAt: parseIsoTimestamp(env.OC_DESKTOP_RELEASE_PUBLISHED_AT),
        winSigned: isTruthyFlag(env.OC_DESKTOP_WIN_SIGNED),
        macSigned: isTruthyFlag(env.OC_DESKTOP_MAC_SIGNED),
        // An explicitly configured but invalid URL may never trigger URL synthesis.
        allowWinFallback: !winUrl?.trim() && isTruthyFlag(env.OC_DESKTOP_RELEASE_PUBLIC),
        win: {
          url: parseSafeHttpUrl(winUrl),
          sha256: parseSha256(env.OC_DESKTOP_WIN_SHA256),
          size: parsePositiveInt(env.OC_DESKTOP_WIN_SIZE),
        },
        macArm64: {
          url: parseSafeHttpUrl(env.OC_DESKTOP_MAC_ARM64_URL),
          sha256: parseSha256(env.OC_DESKTOP_MAC_ARM64_SHA256),
          size: parsePositiveInt(env.OC_DESKTOP_MAC_ARM64_SIZE),
        },
        macX64: {
          url: parseSafeHttpUrl(env.OC_DESKTOP_MAC_X64_URL),
          sha256: parseSha256(env.OC_DESKTOP_MAC_X64_SHA256),
          size: parsePositiveInt(env.OC_DESKTOP_MAC_X64_SIZE),
        },
      };
    },
    readWinSha512: () => parseSha512(env.OC_DESKTOP_WIN_SHA512),
  };
}

export type DesktopReleaseSettings = ReturnType<typeof createDesktopReleaseSettings>;

// The desktop release lane atomically renames this non-public file only after
// all three versioned attachments have passed direct-GET and digest checks.
// Do not merge fields from a previous release or load this file as process env.
const COMMERCIAL_DESKTOP_RELEASE = "/opt/openclaude/openclaude-v5-desktop/current.env";
const PERSONAL_DESKTOP_RELEASE = "/var/lib/openclaude-v5-selfhost/desktop-releases/current.env";

export async function commercialDesktopReleaseSettings(
  fallback: DesktopReleaseSettings,
  read = () => readFile(COMMERCIAL_DESKTOP_RELEASE, "utf8"),
): Promise<DesktopReleaseSettings> {
  return snapshotSettings(fallback, read, "commercial");
}

export async function personalDesktopReleaseSettings(
  fallback: DesktopReleaseSettings,
  read = () => readFile(PERSONAL_DESKTOP_RELEASE, "utf8"),
): Promise<DesktopReleaseSettings> {
  return snapshotSettings(fallback, read, "personal");
}

async function snapshotSettings(
  fallback: DesktopReleaseSettings,
  read: () => Promise<string>,
  edition: "personal" | "commercial",
): Promise<DesktopReleaseSettings> {
  let raw: string;
  try {
    raw = await read();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
  const invalid = () => new Error(`Invalid ${edition} desktop release`);
  if (raw.length > 4096) throw invalid();
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const line of raw.trimEnd().split(/\r?\n/)) {
    const pair = /^(OC_DESKTOP_[A-Z0-9_]+)=([!-~]+)$/.exec(line);
    if (!pair || Object.hasOwn(env, pair[1])) throw invalid();
    env[pair[1]] = pair[2];
  }
  const v = env.OC_DESKTOP_RELEASE_VERSION;
  if (!v || !/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(v) ||
      Object.keys(env).length !== 14 || !parseIsoTimestamp(env.OC_DESKTOP_RELEASE_PUBLISHED_AT) ||
      !/^[01]$/.test(env.OC_DESKTOP_WIN_SIGNED ?? "") || env.OC_DESKTOP_MAC_SIGNED !== env.OC_DESKTOP_WIN_SIGNED ||
      !/^[A-Za-z0-9+/]{86}==$/.test(env.OC_DESKTOP_WIN_SHA512 ?? "")) throw invalid();
  let base = `https://claudeai.chat/desktop-downloads/${v}/`;
  if (edition === "personal") {
    // Only the boot-time installation can establish the site pin. A public
    // snapshot may not rebind a tunnel, select another repo or claim signing.
    const boot = fallback.readManifest();
    const prefix = `https://github.com/${DEFAULT_GITHUB_REPO}/releases/download/desktop-v`;
    const oldPrefix = `${prefix}${boot.version}-personal-`;
    const pin = boot.win.url?.slice(oldPrefix.length, oldPrefix.length + 16);
    if (boot.repo !== DEFAULT_GITHUB_REPO || !pin || !/^[a-f0-9]{16}$/.test(pin) ||
        boot.win.url !== `${oldPrefix}${pin}/Clarvy-Setup-${boot.version}-x64.exe` ||
        !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(boot.version) || boot.winSigned || boot.macSigned) return fallback;
    const order = (version: string) => version.split(".").map(part => part.padStart(9, "0")).join("");
    if (order(v) <= order(boot.version)) return fallback;
    if (env.OC_DESKTOP_WIN_SIGNED !== "0") throw invalid();
    base = `${prefix}${v}-personal-${pin}/`;
    env.COMMERCIAL_BASE_URL = boot.baseUrl;
    env.OC_DESKTOP_PUBLIC_HOST = boot.publicHost;
  }
  const files = [
    ["WIN", "WIN_DOWNLOAD_URL", `Clarvy-Setup-${v}-x64.exe`],
    ["MAC_ARM64", "MAC_ARM64_URL", `Clarvy-${v}-arm64.dmg`],
    ["MAC_X64", "MAC_X64_URL", `Clarvy-${v}-x64.dmg`],
  ] as const;
  for (const [key, url, name] of files) {
    if (env[`OC_DESKTOP_${url}`] !== base + name || !parseSha256(env[`OC_DESKTOP_${key}_SHA256`]) ||
        !parsePositiveInt(env[`OC_DESKTOP_${key}_SIZE`])) throw invalid();
  }
  env.OC_DESKTOP_RELEASE_NOTES = edition === "personal"
    ? "个人版未签名内测包。旧版首次升级请确认安装，新版会自动下载本站后续更新。"
    : env.OC_DESKTOP_WIN_SIGNED === "1"
    ? "已安装从简？打开桌面版即可自动获取更新。"
    : "未签名内测版。已安装从简？打开桌面版即可自动下载更新，安装前请核对校验码。";
  return createDesktopReleaseSettings(env);
}
