import { bearerHeaders, callWithRefresh, fetchWithExecutionGuard } from "./api/http";
import type { AuthSession } from "./types";

const REFERRAL_STORAGE_KEY = "oc_site_referral_v1";
const REFERRAL_VISITOR_KEY = "oc_site_referral_vk";
const SITE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SSO_AUTHORIZE_PREFIX = "/api/sites/oauth/authorize?";

function hasControlOrWhitespaceChar(s: string): boolean {
  if (/\s/.test(s)) return true;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type StoredSiteReferral = {
  slug: string;
  slot: string;
  visitorKey: string;
  clicked?: boolean;
  signupSent?: boolean;
  activeSent?: boolean;
};

let authedFlushInFlight: Promise<boolean> | null = null;

function sanitizeReferralSlug(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  return cleaned && cleaned.length <= 63 && SITE_SLUG_RE.test(cleaned) ? cleaned : null;
}

function sanitizeReferralSlot(raw: string | null): string {
  if (!raw) return "default";
  return raw.trim().slice(0, 64).replace(/[^A-Za-z0-9._:-]/g, "_") || "default";
}

function safeStorageGet(key: string): string | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, val: string): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(key, val);
  } catch (err) {
    void err;
  }
}

function nextVisitorKey(): string {
  const existing = safeStorageGet(REFERRAL_VISITOR_KEY);
  if (existing && existing.length <= 80) return existing;
  const generated =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `vk_${Date.now().toString(36)}`;
  safeStorageSet(REFERRAL_VISITOR_KEY, generated);
  return generated;
}

function readStoredReferral(): StoredSiteReferral | null {
  const raw = safeStorageGet(REFERRAL_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredSiteReferral>;
    const slug = sanitizeReferralSlug(typeof parsed.slug === "string" ? parsed.slug : null);
    if (!slug) return null;
    return {
      slug,
      slot: sanitizeReferralSlot(typeof parsed.slot === "string" ? parsed.slot : null),
      visitorKey:
        typeof parsed.visitorKey === "string" && parsed.visitorKey
          ? parsed.visitorKey.slice(0, 80)
          : nextVisitorKey(),
      clicked: parsed.clicked === true,
      signupSent: parsed.signupSent === true,
      activeSent: parsed.activeSent === true,
    };
  } catch {
    return null;
  }
}

/** Capture `?ref=<slug>[&from=<slot>]`, save to sessionStorage, and report `click` once. */
export function captureLandingSiteReferralFromUrl(
  loc: Pick<Location, "search"> | null | undefined = typeof window !== "undefined" ? window.location : null,
): StoredSiteReferral | null {
  if (!loc?.search) return null;
  const params = new URLSearchParams(loc.search);
  const slug = sanitizeReferralSlug(params.get("ref"));
  if (!slug) return null;
  const slot = sanitizeReferralSlot(params.get("from"));
  const prev = readStoredReferral();
  const entry: StoredSiteReferral =
    prev && prev.slug === slug && prev.slot === slot
      ? prev
      : { slug, slot, visitorKey: prev?.visitorKey ?? nextVisitorKey(), clicked: false };

  if (entry.clicked) {
    safeStorageSet(REFERRAL_STORAGE_KEY, JSON.stringify(entry));
    return entry;
  }
  entry.clicked = true;
  safeStorageSet(REFERRAL_STORAGE_KEY, JSON.stringify(entry));

  void fetchWithExecutionGuard("/api/sites/referrals/track", {
    method: "POST",
    keepalive: true,
    headers: { Accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      slug: entry.slug,
      slot: entry.slot,
      eventType: "click",
      visitorKey: entry.visitorKey,
    }),
  }).catch(() => {});

  return entry;
}

/** Flush one explicit authenticated referral stage (`signup` on new registration, `active` on real chat/creation). */
export function flushAuthedSiteReferral(
  authSession: AuthSession | null | undefined,
  opts: { stage: "signup" | "active" },
): Promise<boolean> {
  if (!authSession || !authSession.snapshot().token) return Promise.resolve(false);
  const stage = opts.stage;
  const run = async (): Promise<boolean> => {
    const entry = readStoredReferral();
    if (!entry) return false;
    if (stage === "signup" && entry.signupSent) return false;
    if (stage === "active" && entry.activeSent) return false;

    try {
      const res = await callWithRefresh(authSession, (token) =>
        fetchWithExecutionGuard("/api/sites/referrals/track", {
          method: "POST",
          credentials: "include",
          keepalive: true,
          headers: bearerHeaders(token, true),
          body: JSON.stringify({
            slug: entry.slug,
            slot: entry.slot,
            eventType: stage,
            visitorKey: entry.visitorKey,
          }),
        }),
      );
      if (!res.ok) return false;
      const body = (await res.json().catch(() => null)) as { recorded?: unknown } | null;
      const recorded = body?.recorded !== false;
      if (stage === "signup") {
        entry.signupSent = true;
        safeStorageSet(REFERRAL_STORAGE_KEY, JSON.stringify(entry));
        return recorded;
      }
      if (recorded) {
        entry.activeSent = true;
        safeStorageSet(REFERRAL_STORAGE_KEY, JSON.stringify(entry));
      }
      return recorded;
    } catch {
      /* ignore transient telemetry failure */
      return false;
    }
  };

  const chained = (authedFlushInFlight ?? Promise.resolve(false)).then(run, run);
  authedFlushInFlight = chained.finally(() => {
    if (authedFlushInFlight === chained) authedFlushInFlight = null;
  });
  return chained;
}

/** Strict allowlist: ONLY local relative `/api/sites/oauth/authorize?...` without `//`, `\\`, or control chars. */
export function validateSafeSsoReturnTo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    !trimmed.startsWith(SSO_AUTHORIZE_PREFIX) ||
    trimmed.includes("//") ||
    trimmed.includes("\\") ||
    hasControlOrWhitespaceChar(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, "https://sso-local.invalid");
    if (
      parsed.origin !== "https://sso-local.invalid" ||
      parsed.pathname !== "/api/sites/oauth/authorize" ||
      parsed.search.length <= 1
    ) {
      return null;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function peekSafeSsoReturnTo(
  loc: Pick<Location, "search"> | null | undefined = typeof window !== "undefined" ? window.location : null,
): string | null {
  if (!loc?.search) return null;
  return validateSafeSsoReturnTo(new URLSearchParams(loc.search).get("returnTo"));
}

export function consumeSafeSsoReturnTo(
  loc: Pick<Location, "search"> | null | undefined = typeof window !== "undefined" ? window.location : null,
  navigate?: (safeTarget: string) => void,
): string | null {
  if (!loc?.search) return null;
  const params = new URLSearchParams(loc.search);
  const safeTarget = validateSafeSsoReturnTo(params.get("returnTo"));
  if (!safeTarget) return null;

  if (typeof window !== "undefined" && loc === window.location) {
    params.delete("returnTo");
    params.delete("login");
    const qs = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`);
    if (!navigate) {
      try {
        window.location.assign(safeTarget);
      } catch (err) {
        void err;
      }
    }
  }
  navigate?.(safeTarget);
  return safeTarget;
}
