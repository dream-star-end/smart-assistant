import { useCallback, useEffect, useLayoutEffect, useState, type SetStateAction } from "react";
import { flushDraft, readDraft, stageDraft } from "../lib/composerDraft";

type Draft = { key: string | undefined; text: string };

/** The text and its owner move together; a new key must never inherit old text. */
export function useComposerDraft(key: string | undefined) {
  const [draft, setDraft] = useState<Draft>(() => ({ key, text: key ? readDraft(key) : "" }));
  if (draft.key !== key) {
    // Flush the previous owner synchronously before reading the next owner so
    // rapid key switches never lose the last edit/deletion or cross-contaminate.
    if (draft.key) flushDraft(draft.key);
    // React retries this component before committing children/effects. Unlike a passive
    // key-change effect, no frame (or persistence effect) can pair old text with a new key.
    setDraft({ key, text: key ? readDraft(key) : "" });
  }

  const setText = useCallback((next: SetStateAction<string>) => {
    setDraft((current) => {
      const text = typeof next === "function" ? next(current.text) : next;
      return text === current.text ? current : { ...current, text };
    });
  }, []);

  // Stage in memory synchronously during commit so readDraft() / moveDraft() always
  // observe the latest edit immediately without blocking paint on sessionStorage I/O.
  useLayoutEffect(() => {
    if (!draft.key) return;
    stageDraft(draft.key, draft.text);
  }, [draft]);

  // Flush staged draft to sessionStorage asynchronously after paint (passive effect),
  // avoiding synchronous storage writes inside the keystroke layout commit.
  useEffect(() => {
    const ownerKey = draft.key;
    if (!ownerKey) return;
    flushDraft(ownerKey);
  }, [draft]);

  // Synchronous safety flush on pagehide, tab hide, key switch cleanup, or unmount.
  useEffect(() => {
    const ownerKey = draft.key;
    if (!ownerKey) return;
    const onFlush = () => flushDraft(ownerKey);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flushDraft(ownerKey);
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", onFlush);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onFlush);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      flushDraft(ownerKey);
    };
  }, [draft.key]);

  return [draft.text, setText] as const;
}
