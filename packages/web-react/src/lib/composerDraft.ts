import { COMPOSER_DRAFT_BYTES } from "@openclaude/protocol/browser";

const PREFIX = "oc_v5_composer_draft:";
/** sessionStorage 草稿上限(字节)。超过只留内存、刷新不保留;Composer 据此给用户预警(C-21)。 */
export const DRAFT_MAX_BYTES = COMPOSER_DRAFT_BYTES;

/** 草稿是否已超过本地保存上限(与 writeDraft 的判定同源)。UTF-8 单字符最多 4 字节,不可能超限时不真算。 */
export function draftExceedsStorage(text: string): boolean {
  if (text.length * 4 <= DRAFT_MAX_BYTES) return false;
  return new Blob([text]).size > DRAFT_MAX_BYTES;
}
export const NEW_COMPOSER_DRAFT_KEY = "new";
// Storage has a size/quota limit; keep rejected drafts in this tab's memory so a
// session switch cannot restore an older saved prefix. These do not survive reload.
const volatileDrafts = new Map<string, string>();
// Staged drafts awaiting asynchronous sessionStorage flush (readDraft always sees them immediately).
const pendingDrafts = new Map<string, string>();

function storageKey(key: string): string {
  return `${PREFIX}${key}`;
}

/** Bind a session draft key to a stable account id. Legacy unscoped keys stay as-is. */
export function accountDraftKey(sessionKey: string, accountId?: string | null): string {
  const id = accountId?.trim();
  return id ? `${id}:${sessionKey}` : sessionKey;
}

export function isNewComposerDraftKey(key: string | undefined | null): boolean {
  return key === NEW_COMPOSER_DRAFT_KEY || !!key?.endsWith(`:${NEW_COMPOSER_DRAFT_KEY}`);
}

/** Keep only drafts scoped to the verified owner, including pending/oversized text. */
export function purgeForeignComposerDrafts(accountId: string): void {
  const id = accountId.trim();
  const keep = (key: string) => !!id && key.startsWith(`${id}:`);
  for (const drafts of [pendingDrafts, volatileDrafts]) {
    for (const key of drafts.keys()) {
      if (!keep(key)) drafts.delete(key);
    }
  }
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(PREFIX) && !keep(key.slice(PREFIX.length))) sessionStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable: memory already filtered */
  }
}

/** Explicit logout clears this tab, even when no prior UID is known. */
export function teardownComposerDrafts(_accountId?: string | null): void {
  purgeForeignComposerDrafts("");
}

export function stageDraft(key: string, text: string): void {
  if (!key) return;
  pendingDrafts.set(key, text);
}

export function flushDraft(key: string): void {
  if (!key || !pendingDrafts.has(key)) return;
  const text = pendingDrafts.get(key)!;
  pendingDrafts.delete(key);
  if (text) writeDraft(key, text);
  else clearDraft(key);
}

export function readDraft(key: string): string {
  if (!key) return "";
  if (pendingDrafts.has(key)) return pendingDrafts.get(key)!;
  if (volatileDrafts.has(key)) return volatileDrafts.get(key)!;
  try {
    return sessionStorage.getItem(storageKey(key)) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(key: string, text: string): void {
  if (!key) return;
  pendingDrafts.delete(key);
  try {
    if (draftExceedsStorage(text)) {
      volatileDrafts.set(key, text);
      sessionStorage.removeItem(storageKey(key));
      return;
    }
    sessionStorage.setItem(storageKey(key), text);
    volatileDrafts.delete(key);
  } catch {
    volatileDrafts.set(key, text);
  }
}

export function clearDraft(key: string): void {
  if (!key) return;
  pendingDrafts.delete(key);
  try {
    sessionStorage.removeItem(storageKey(key));
    volatileDrafts.delete(key);
  } catch {
    // Remember deletion even when storage is temporarily unavailable.
    volatileDrafts.set(key, "");
  }
}

/** Only for allocating an ID to the SAME unsent session (e.g. GitHub/goal setup). */
export function moveDraft(from: string, to: string): void {
  if (!from || !to || from === to) return;
  const text = readDraft(from);
  if (text) writeDraft(to, text);
  else clearDraft(to);
  clearDraft(from);
}
