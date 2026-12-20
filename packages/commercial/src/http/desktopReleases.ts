/**
 * Public desktop release metadata and electron-updater `latest.yml` endpoints
 * (`GET /api/desktop/releases/latest`, `GET /api/desktop/releases/latest.yml`).
 */

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import { readDesktopPublicHost } from "../desktop/publicHost.js";
import type { RateLimitConfig } from "../middleware/rateLimit.js";
import { enforceRateLimit, type CommercialHttpDeps, type RequestContext } from "./handlers.js";
import { HttpError, sendJson } from "./util.js";

export const DESKTOP_RELEASES_RATE_LIMIT: RateLimitConfig = {
  scope: "desktop_releases",
  windowSeconds: 60,
  max: 120,
};

const DEFAULT_RELEASE_VERSION = "0.5.0";
const DEFAULT_GITHUB_REPO = "dream-star-end/smart-assistant";
const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]{1,64}$/;
const SAFE_GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SHA512_B64_RE = /^[A-Za-z0-9+/=]{64,128}$/;

export interface DesktopPlatformRelease {
  url: string | null;
  fileName: string;
  sha256: string | null;
  size: number | null;
  signed: boolean;
}

export interface DesktopReleaseManifest {
  edition: "personal" | "commercial";
  installOrigin: string | null;
  downloadOrigin?: string;
  version: string;
  configured: boolean;
  releasePageUrl: string;
  publishedAt: string | null;
  notes: string;
  platforms: {
    "win32-x64": DesktopPlatformRelease;
    "darwin-arm64": DesktopPlatformRelease;
    "darwin-x64": DesktopPlatformRelease;
  };
}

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

function fileNameFromUrl(url: string | null, fallback: string): string {
  if (!url) return fallback;
  try {
    const seg = new URL(url).pathname.split("/").filter(Boolean).pop();
    if (seg && /^[A-Za-z0-9._+-]{1,180}$/.test(seg)) return seg;
  } catch {
    /* ignore */
  }
  return fallback;
}

function yamlSingleQuote(value: string): string {
  const cleaned = value.replace(/[\r\n\0]/g, "");
  return `'${cleaned.replace(/'/g, "''")}'`;
}

// Only the server flavor chooses the edition. Host may *narrow* the configured
// personal assets to this HTTPS site; it never supplies a download URL or a
// desktop navigation target. See apps/desktop/scripts/prepare-release.mjs.
function personalSite(host: string): string | null {
  if (!/^[a-z0-9.-]+(?::[0-9]+)?$/i.test(host)) return null;
  try {
    const url = new URL(`https://${host}`);
    if (url.hostname === "claudeai.chat" || url.host !== host.toLowerCase().replace(/:443$/, "")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function buildDesktopReleaseManifest(
  env: NodeJS.ProcessEnv = process.env,
  personalHost?: string,
): DesktopReleaseManifest {
  const version = parseSafeVersion(env.OC_DESKTOP_RELEASE_VERSION);
  const repo = parseSafeRepo(env.OC_DESKTOP_GITHUB_REPO);
  const personal = personalHost !== undefined;
  const site = personal ? personalSite(personalHost) : "https://claudeai.chat";
  // The personal website may be reached through a rotating Quick Tunnel.
  // Only alias it when BOTH the canonical web origin and the device endpoint
  // pin the same IP. The release tag still has to match that IP exactly.
  const ip = readDesktopPublicHost(env);
  const tunnel = personal && site && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(site);
  const origin = tunnel && ip && isIPv4(ip) && env.COMMERCIAL_BASE_URL === `https://${ip}`
    ? env.COMMERCIAL_BASE_URL
    : site;
  const siteId = personal && origin ? createHash("sha256").update(origin).digest("hex").slice(0, 16) : null;
  const tag = `desktop-v${encodeURIComponent(version)}${siteId ? `-personal-${siteId}` : ""}`;
  const base = `https://github.com/${repo}/releases`;
  function assetUrl(raw: string | undefined, name: string, sha: string | undefined): string | null {
    const url = parseSafeHttpUrl(raw);
    if (!url || !origin) return null;
    // Never offer a generic/old commercial build as a personal download,
    // or use its checksums for a synthesized URL belonging to a different tag.
    if (personal) {
      return siteId && parseSha256(sha) && url === `${base}/download/${tag}/${name}` ? url : null;
    }
    // Preserve existing commercial CDN naming and signed download links.
    return url.includes("-personal-") ? null : url;
  }

  const winDefaultFileName = `Clarvy-Setup-${version}-x64.exe`;
  const winUrl = assetUrl(env.OC_DESKTOP_WIN_DOWNLOAD_URL, winDefaultFileName, env.OC_DESKTOP_WIN_SHA256) ??
    (!personal && !env.OC_DESKTOP_WIN_DOWNLOAD_URL?.trim() && isTruthyFlag(env.OC_DESKTOP_RELEASE_PUBLIC)
      ? `${base}/download/${tag}/${winDefaultFileName}` : null);
  const macArm64Url = assetUrl(env.OC_DESKTOP_MAC_ARM64_URL, `Clarvy-${version}-arm64.dmg`, env.OC_DESKTOP_MAC_ARM64_SHA256);
  const macX64Url = assetUrl(env.OC_DESKTOP_MAC_X64_URL, `Clarvy-${version}-x64.dmg`, env.OC_DESKTOP_MAC_X64_SHA256);
  const available = Boolean(winUrl || macArm64Url || macX64Url);
  const releasePageUrl = personal ? (available ? `${base}/tag/${tag}` : "") : `${base}/latest`;
  const notes = (env.OC_DESKTOP_RELEASE_NOTES ?? "").trim().slice(0, 2000);
  const publishedAt = parseIsoTimestamp(env.OC_DESKTOP_RELEASE_PUBLISHED_AT);
  const winSigned = isTruthyFlag(env.OC_DESKTOP_WIN_SIGNED);
  const macSigned = isTruthyFlag(env.OC_DESKTOP_MAC_SIGNED);

  return {
    edition: personal ? "personal" : "commercial",
    installOrigin: available ? origin : null,
    ...(available && site && site !== origin ? { downloadOrigin: site } : {}),
    version,
    configured: Boolean(winUrl),
    releasePageUrl,
    publishedAt: available ? publishedAt : null,
    notes: available ? notes : "",
    platforms: {
      "win32-x64": {
        url: winUrl,
        fileName: fileNameFromUrl(winUrl, winDefaultFileName),
        sha256: winUrl ? parseSha256(env.OC_DESKTOP_WIN_SHA256) : null,
        size: winUrl ? parsePositiveInt(env.OC_DESKTOP_WIN_SIZE) : null,
        signed: Boolean(winUrl && winSigned),
      },
      "darwin-arm64": {
        url: macArm64Url,
        fileName: fileNameFromUrl(macArm64Url, `Clarvy-${version}-arm64.dmg`),
        sha256: macArm64Url ? parseSha256(env.OC_DESKTOP_MAC_ARM64_SHA256) : null,
        size: macArm64Url ? parsePositiveInt(env.OC_DESKTOP_MAC_ARM64_SIZE) : null,
        signed: Boolean(macArm64Url && macSigned),
      },
      "darwin-x64": {
        url: macX64Url,
        fileName: fileNameFromUrl(macX64Url, `Clarvy-${version}-x64.dmg`),
        sha256: macX64Url ? parseSha256(env.OC_DESKTOP_MAC_X64_SHA256) : null,
        size: macX64Url ? parsePositiveInt(env.OC_DESKTOP_MAC_X64_SIZE) : null,
        signed: Boolean(macX64Url && macSigned),
      },
    },
  };
}

export function renderElectronUpdaterLatestYml(
  manifest: DesktopReleaseManifest,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const win = manifest.platforms["win32-x64"];
  if (!win.url) return null;
  const sha512 = parseSha512(env.OC_DESKTOP_WIN_SHA512);
  const lines: string[] = [
    `version: ${yamlSingleQuote(manifest.version)}`,
    "files:",
    `  - url: ${yamlSingleQuote(win.url)}`,
  ];
  if (sha512) lines.push(`    sha512: ${yamlSingleQuote(sha512)}`);
  if (win.sha256) lines.push(`    sha256: ${yamlSingleQuote(win.sha256)}`);
  if (win.size !== null) lines.push(`    size: ${win.size}`);
  lines.push(`path: ${yamlSingleQuote(win.fileName)}`);
  if (sha512) lines.push(`sha512: ${yamlSingleQuote(sha512)}`);
  if (win.sha256) lines.push(`sha256: ${yamlSingleQuote(win.sha256)}`);
  lines.push(`releaseDate: ${yamlSingleQuote(manifest.publishedAt ?? new Date().toISOString())}`);
  return `${lines.join("\n")}\n`;
}

export async function handleDesktopReleasesLatest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await enforceRateLimit(deps, DESKTOP_RELEASES_RATE_LIMIT, ctx.clientIp);
  sendJson(res, 200, buildDesktopReleaseManifest(env, deps.isSelfhostV5 ? req.headers.host ?? "" : undefined), {
    "Cache-Control": "public, max-age=120",
  });
}

export async function handleDesktopReleasesLatestYml(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await enforceRateLimit(deps, DESKTOP_RELEASES_RATE_LIMIT, ctx.clientIp);
  const manifest = buildDesktopReleaseManifest(env, deps.isSelfhostV5 ? req.headers.host ?? "" : undefined);
  const yml = renderElectronUpdaterLatestYml(manifest, env);
  if (!yml) {
    throw new HttpError(404, "RELEASE_NOT_CONFIGURED", "desktop release is not configured");
  }
  const buf = Buffer.from(yml, "utf8");
  res.writeHead(200, {
    "Content-Type": "text/yaml; charset=utf-8",
    "Cache-Control": "public, max-age=120",
    "Content-Length": String(buf.length),
  });
  res.end(buf);
}
