export type CollabSlashMode = "advisor" | "team" | "solo";

export function parseCollabSlashCommand(
  rawText: string,
): { mode: CollabSlashMode; restText: string } | null {
  const match = /^\/(advisor|team|solo)(?:\s+([\s\S]*))?$/i.exec(rawText.trim());
  if (!match) return null;
  const mode = match[1]!.toLowerCase() as CollabSlashMode;
  return { mode, restText: (match[2] ?? "").trim() };
}
