import { createContext } from "react";

type LocalValues = Record<string, unknown>;

// Compare complete statements, never raw prefixes (e.g. "$qty = 1" vs "$qty = 10").
export function continuesProgram(before: string, after: string) {
  return before === after || after.startsWith(before + "\n");
}

// The live row and its canonical history row may be different React trees. Keep
// only explicitly edited bindings in this mounted transcript, never in IDB/tape.
export function createOpenUiSession() {
  const edited = new Map<string, { source: string; values: LocalValues }>();
  return {
    read(key: string, source: string) {
      const entry = edited.get(key);
      return entry && continuesProgram(entry.source, source) ? entry.values : undefined;
    },
    save(key: string, source: string, state: LocalValues) {
      const values = Object.fromEntries(Object.entries(state).filter(([k, v]) =>
        k.startsWith("$") && (typeof v === "boolean" || (typeof v === "string" && v.length <= 240) || Number.isFinite(v)),
      ));
      edited.delete(key);
      if (edited.size >= 24) edited.delete(edited.keys().next().value!);
      edited.set(key, { source, values });
    },
    reset(key: string) { edited.delete(key); },
  };
}

export const OpenUiSession = createContext<ReturnType<typeof createOpenUiSession> | null>(null);
