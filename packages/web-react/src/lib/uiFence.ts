/** OCV5-1167: moved to @openclaude/client-core (zero-DOM). Thin re-export keeps legacy import paths stable. */
export * from "@openclaude/client-core/uiFence";

/** Render-only: downgraded user text must not manufacture a new native UI fence. */
export function neutralizeUiFenceLanguagesForRender(text: string): string {
  // Markdown decodes character references/backslash escapes in info strings. Encoded
  // languages are deliberately plain here; no downgraded text may manufacture native UI.
  return text.replace(/(`{3,}|~{3,})([^\r\n]*)/g, (whole, fence: string, info: string) =>
    /^[ \t]*(?:ui|openui(?:-lang)?)(?=\s|$)/i.test(info) || /[&\\]/.test(info) ? `${fence}json` : whole,
  );
}
