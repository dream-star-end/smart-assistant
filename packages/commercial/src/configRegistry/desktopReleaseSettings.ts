/** Public desktop release metadata only. URL-to-site binding and tag checks
 * are request policy, not configuration, and stay in the HTTP handler. */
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
