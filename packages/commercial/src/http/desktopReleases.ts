/**
 * Public desktop release metadata and electron-updater `latest.yml` endpoints
 * (`GET /api/desktop/releases/latest`, `GET /api/desktop/releases/latest.yml`).
 */

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { matchesPinnedDesktopOrigin } from "../transport/localEndpoints.js";
import { commercialDesktopReleaseSettings, createDesktopReleaseSettings, personalDesktopReleaseSettings, type DesktopReleaseSettings } from "../configRegistry/desktopReleaseSettings.js";
import { readDesktopPublicHost } from "../desktop/publicHost.js";
import type { RateLimitConfig } from "../middleware/rateLimit.js";
import { enforceRateLimit, type CommercialHttpDeps, type RequestContext } from "./handlers.js";
import { HttpError, sendJson } from "./util.js";

export const DESKTOP_RELEASES_RATE_LIMIT: RateLimitConfig = {
  scope: "desktop_releases",
  windowSeconds: 60,
  max: 120,
};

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
  env?: NodeJS.ProcessEnv,
  personalHost?: string,
): DesktopReleaseManifest {
  return buildManifest(createDesktopReleaseSettings(env), personalHost);
}

function buildManifest(settings: DesktopReleaseSettings, personalHost?: string): DesktopReleaseManifest {
  const {
    version, repo, publicHost, baseUrl, win, macArm64, macX64, allowWinFallback,
    notes, publishedAt, winSigned, macSigned,
  } = settings.readManifest();
  const personal = personalHost !== undefined;
  const site = personal ? personalSite(personalHost) : "https://claudeai.chat";
  // The personal website may be reached through a rotating Quick Tunnel.
  // Only alias it when BOTH the canonical web origin and the device endpoint
  // pin the same IP. The release tag still has to match that IP exactly.
  const ip = readDesktopPublicHost({ OC_DESKTOP_PUBLIC_HOST: publicHost });
  const tunnel = personal && site && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(site);
  const origin = tunnel && ip && matchesPinnedDesktopOrigin(ip, baseUrl)
    ? baseUrl
    : site;
  const siteId = personal && origin ? createHash("sha256").update(origin).digest("hex").slice(0, 16) : null;
  const tag = `desktop-v${encodeURIComponent(version)}${siteId ? `-personal-${siteId}` : ""}`;
  const base = `https://github.com/${repo}/releases`;
  function assetUrl({ url, sha256 }: typeof win, name: string): string | null {
    if (!url || !origin) return null;
    // Never offer a generic/old commercial build as a personal download,
    // or use its checksums for a synthesized URL belonging to a different tag.
    if (personal) {
      return siteId && sha256 && url === `${base}/download/${tag}/${name}` ? url : null;
    }
    // Preserve existing commercial CDN naming and signed download links.
    return url.includes("-personal-") ? null : url;
  }

  const winDefaultFileName = `Clarvy-Setup-${version}-x64.exe`;
  const winUrl = assetUrl(win, winDefaultFileName) ??
    (!personal && allowWinFallback
      ? `${base}/download/${tag}/${winDefaultFileName}` : null);
  const macArm64Url = assetUrl(macArm64, `Clarvy-${version}-arm64.dmg`);
  const macX64Url = assetUrl(macX64, `Clarvy-${version}-x64.dmg`);
  const available = Boolean(winUrl || macArm64Url || macX64Url);
  // The commercial job stages an index with the installers. Existing pages
  // (including Linux visitors) and old shells use this URL as their fallback.
  // Never derive it from Host or an arbitrary third-party installer URL.
  const officialDir = `https://claudeai.chat/desktop-downloads/${encodeURIComponent(version)}/`;
  const hasOfficialIndex = winUrl === officialDir + winDefaultFileName ||
    macArm64Url === `${officialDir}Clarvy-${version}-arm64.dmg` ||
    macX64Url === `${officialDir}Clarvy-${version}-x64.dmg`;
  const releasePageUrl = personal
    ? (available ? `${base}/tag/${tag}` : "")
    : (hasOfficialIndex ? officialDir : `${base}/latest`);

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
        sha256: winUrl ? win.sha256 : null,
        size: winUrl ? win.size : null,
        signed: Boolean(winUrl && winSigned),
      },
      "darwin-arm64": {
        url: macArm64Url,
        fileName: fileNameFromUrl(macArm64Url, `Clarvy-${version}-arm64.dmg`),
        sha256: macArm64Url ? macArm64.sha256 : null,
        size: macArm64Url ? macArm64.size : null,
        signed: Boolean(macArm64Url && macSigned),
      },
      "darwin-x64": {
        url: macX64Url,
        fileName: fileNameFromUrl(macX64Url, `Clarvy-${version}-x64.dmg`),
        sha256: macX64Url ? macX64.sha256 : null,
        size: macX64Url ? macX64.size : null,
        signed: Boolean(macX64Url && macSigned),
      },
    },
  };
}

export function renderElectronUpdaterLatestYml(
  manifest: DesktopReleaseManifest,
  env?: NodeJS.ProcessEnv,
): string | null {
  return renderLatestYml(manifest, createDesktopReleaseSettings(env));
}

function renderLatestYml(manifest: DesktopReleaseManifest, settings: DesktopReleaseSettings): string | null {
  const win = manifest.platforms["win32-x64"];
  if (!win.url) return null;
  const sha512 = settings.readWinSha512();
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

async function currentSettings(deps: CommercialHttpDeps, env?: NodeJS.ProcessEnv) {
  const settings = createDesktopReleaseSettings(env);
  if (env !== undefined) return settings;
  try {
    if (deps.isSelfhostV5) return await personalDesktopReleaseSettings(settings);
    return await commercialDesktopReleaseSettings(settings);
  } catch {
    throw new HttpError(503, "RELEASE_UNAVAILABLE", "desktop release temporarily unavailable");
  }
}

export async function handleDesktopReleasesLatest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  await enforceRateLimit(deps, DESKTOP_RELEASES_RATE_LIMIT, ctx.clientIp);
  const settings = await currentSettings(deps, env);
  sendJson(res, 200, buildManifest(settings, deps.isSelfhostV5 ? req.headers.host ?? "" : undefined), {
    "Cache-Control": "public, max-age=120",
  });
}

export async function handleDesktopReleasesLatestYml(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  await enforceRateLimit(deps, DESKTOP_RELEASES_RATE_LIMIT, ctx.clientIp);
  const settings = await currentSettings(deps, env);
  const manifest = buildManifest(settings, deps.isSelfhostV5 ? req.headers.host ?? "" : undefined);
  const yml = renderLatestYml(manifest, settings);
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
