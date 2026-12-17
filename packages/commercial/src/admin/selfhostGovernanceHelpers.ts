/**
 * Pure filesystem & JSON safety helpers for SelfhostGovernanceService.
 */
import { lstat, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";

export type JsonRecord = Record<string, unknown>;
export type SafeReadOutcome =
  | { status: "ok"; text: string; realPath: string }
  | { status: "missing" }
  | { status: "invalid"; reason: string };
export type JsonReadChecked =
  | { status: "ok"; doc: JsonRecord }
  | { status: "missing" }
  | { status: "error"; reason: string };

export function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === code;
}

export function parseJsonObject(raw: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as JsonRecord) : null;
  } catch {
    // best-effort: malformed optional metadata is treated as absent
    return null;
  }
}

export async function resolveRegularDir(
  dirPath: string,
): Promise<{ status: "ok"; realDir: string } | { status: "missing" } | { status: "invalid"; reason: string }> {
  try {
    const dirStat = await lstat(dirPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { status: "invalid", reason: "base directory is not a regular directory" };
    return { status: "ok", realDir: await realpath(dirPath) };
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) return { status: "missing" };
    return { status: "invalid", reason: err instanceof Error ? err.message : "stat dir failed" };
  }
}

export async function resolveRegularFileInDir(
  dirPath: string,
  fileName: string,
): Promise<{ status: "ok"; realPath: string; size: number } | { status: "missing" } | { status: "invalid"; reason: string }> {
  if (/[/\\\0]|\.\./.test(fileName)) return { status: "invalid", reason: "illegal filename" };
  const dirRes = await resolveRegularDir(dirPath);
  if (dirRes.status !== "ok") return dirRes;
  const candidate = path.join(dirRes.realDir, fileName);
  try {
    const st = await lstat(candidate);
    if (st.isSymbolicLink() || !st.isFile()) return { status: "invalid", reason: "symlink or non-regular file" };
    const realCandidate = await realpath(candidate);
    if (!realCandidate.startsWith(`${dirRes.realDir}${path.sep}`)) return { status: "invalid", reason: "resolved path escapes base directory" };
    return { status: "ok", realPath: realCandidate, size: st.size };
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) return { status: "missing" };
    return { status: "invalid", reason: err instanceof Error ? err.message : "stat failed" };
  }
}

export async function readRegularFileWithinDir(dirPath: string, fileName: string, maxBytes: number): Promise<SafeReadOutcome> {
  const res = await resolveRegularFileInDir(dirPath, fileName);
  if (res.status !== "ok") return res;
  if (res.size > maxBytes) return { status: "invalid", reason: `file exceeds ${maxBytes} bytes limit` };
  try {
    return { status: "ok", text: await readFile(res.realPath, "utf8"), realPath: res.realPath };
  } catch (err) {
    return { status: "invalid", reason: err instanceof Error ? err.message : "read failed" };
  }
}

export async function readOptionalJsonChecked(dirPath: string, fileName: string, maxBytes: number): Promise<JsonReadChecked> {
  const res = await readRegularFileWithinDir(dirPath, fileName, maxBytes);
  if (res.status === "missing") return { status: "missing" };
  if (res.status === "invalid") return { status: "error", reason: `${fileName}: ${res.reason}` };
  const doc = parseJsonObject(res.text);
  if (!doc) return { status: "error", reason: `${fileName}: JSON 格式损坏` };
  return { status: "ok", doc };
}

export async function readTailWithinDir(dirPath: string, fileName: string, tailBytes: number): Promise<string | null> {
  const res = await resolveRegularFileInDir(dirPath, fileName);
  if (res.status !== "ok" || res.size === 0) return null;
  const start = Math.max(0, res.size - tailBytes);
  const length = res.size - start;
  const fh = await open(res.realPath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    if (start === 0) return chunk;
    const firstNl = chunk.indexOf("\n");
    return firstNl >= 0 ? chunk.slice(firstNl + 1) : "";
  } finally {
    await fh.close();
  }
}
