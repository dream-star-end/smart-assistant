/**
 * Remote chunk upload & CAS media fallback hooks for the gateway deps object.
 *
 * Kept out of index.ts so that file stays under the line ratchet.
 */
import { readFile } from "node:fs/promises";
import {
  assembleFiles,
  deleteFile,
  getFile,
  putFileFromPath,
  resolveServiceableHostTarget,
  statFile,
  streamFileTo,
  usageForDir,
} from "./nodeAgentClient.js";
import { isNodeAgentExplicitDenialError } from "./nodeAgentRangeStream.js";

const MAX_CAS_MIRROR_BYTES = 64 * 1024 * 1024;
const MAX_TRACKED_CHUNK_UPLOADS = 512;
const CHUNK_PART_BASENAME_RE = /(?:^|\/)\.part-([a-f0-9]{32})-\d+$/i;

export interface CasMediaWriteFence {
  readonly tombstoneId: string | null;
  readonly startedAtMs: number;
}

export interface RemoteHostChunkHooks {
  pushRemoteHostUploadFromPath?: (args: {
    hostUuid: string;
    remotePath: string;
    localPath: string;
    length: number;
  }) => Promise<void>;
  sumRemoteUploadUsage?: (args: {
    hostUuid: string;
    remoteDir: string;
  }) => Promise<{
    usedBytes: number;
    truncated: boolean;
    files: { name: string; size: number; mtimeMs: number }[];
  }>;
  assembleRemoteHostUpload?: (args: {
    hostUuid: string;
    remoteDir: string;
    uploadId: string;
    count: number;
    ext: string;
    expectedSize: number;
  }) => Promise<{ sha256: string; size: number }>;
  deleteRemoteHostUpload?: (args: { hostUuid: string; remotePath: string }) => Promise<void>;
  openRemoteHostMedia?: (args: {
    hostUuid: string;
    remotePath: string;
    dest: NodeJS.WritableStream;
    resolveRange?: (totalSize: number) => { start: number; end: number } | null;
    isHead?: boolean;
    onReady: (info: {
      size: number;
      range?: { start: number; end: number } | null;
      contentLength?: number;
    }) => boolean;
  }) => Promise<"ok" | "missing" | "rejected" | "denied">;
  openCasMediaFallback?: (args: {
    userId: string;
    filename: string;
    dest: NodeJS.WritableStream;
    resolveRange?: (totalSize: number) => { start: number; end: number } | null;
    isHead?: boolean;
    isFileBlocked?: (pathOrName: string) => boolean;
    onReady: (info: {
      totalSize: number;
      range: { start: number; end: number } | null;
      contentLength: number;
      sha256?: string;
      isImmutableDigest?: boolean;
      policyCheckPaths?: readonly string[];
    }) => boolean;
  }) => Promise<"ok" | "missing" | "rejected">;
}

export interface CasMediaChunkMirrorCallbacks {
  readonly captureRemotePathWriteBaseline?: (
    remotePath: string,
    startedAtMs?: number,
  ) => Promise<CasMediaWriteFence | undefined>;
  readonly mirrorRemotePathBytes?: (
    remotePath: string,
    bytes: Uint8Array,
    opts?: {
      readonly writeBaseline?: CasMediaWriteFence;
      readonly operationStartedAtMs?: number;
    },
  ) => Promise<void>;
  readonly deleteRemotePathInCas?: (remotePath: string) => Promise<void>;
  readonly openCasMediaFallback?: RemoteHostChunkHooks["openCasMediaFallback"];
}

export interface RemoteHostChunkIoOverrides {
  readonly resolveTarget?: typeof resolveServiceableHostTarget;
  readonly putFileFromPath?: typeof putFileFromPath;
  readonly readLocalFile?: (localPath: string) => Promise<Buffer>;
  readonly assembleFiles?: typeof assembleFiles;
  readonly getFile?: typeof getFile;
  readonly deleteFile?: typeof deleteFile;
}

function recordChunkUploadStartFence(
  uploadStartFences: Map<string, number>,
  remotePath: string,
  startedAtMs: number,
): void {
  const match = CHUNK_PART_BASENAME_RE.exec(remotePath);
  if (!match) return;
  const uploadId = match[1]!.toLowerCase();
  const prev = uploadStartFences.get(uploadId);
  if (prev !== undefined && prev <= startedAtMs) return;
  if (uploadStartFences.size >= MAX_TRACKED_CHUNK_UPLOADS && !uploadStartFences.has(uploadId)) {
    const oldest = uploadStartFences.keys().next().value;
    if (oldest !== undefined) uploadStartFences.delete(oldest);
  }
  uploadStartFences.set(uploadId, startedAtMs);
}

async function pushRemoteUploadFromPathWithCasMirror(
  cas: CasMediaChunkMirrorCallbacks | undefined,
  uploadStartFences: Map<string, number>,
  io: RemoteHostChunkIoOverrides | undefined,
  args: { hostUuid: string; remotePath: string; localPath: string; length: number },
): Promise<void> {
  const operationStartedAtMs = Date.now();
  recordChunkUploadStartFence(uploadStartFences, args.remotePath, operationStartedAtMs);
  const writeBaseline = cas?.captureRemotePathWriteBaseline
    ? await cas.captureRemotePathWriteBaseline(args.remotePath, operationStartedAtMs).catch(() => undefined)
    : undefined;
  const target = await (io?.resolveTarget ?? resolveServiceableHostTarget)(args.hostUuid);
  try {
    await (io?.putFileFromPath ?? putFileFromPath)(
      target,
      args.remotePath,
      args.localPath,
      args.length,
      0o644,
      1000,
      1000,
    );
  } finally {
    target.psk?.fill(0);
  }
  if (!cas?.mirrorRemotePathBytes || args.length > MAX_CAS_MIRROR_BYTES) return;
  try {
    const bytes = await (io?.readLocalFile ?? readFile)(args.localPath);
    await cas.mirrorRemotePathBytes(
      args.remotePath,
      bytes,
      writeBaseline ? { writeBaseline } : { operationStartedAtMs },
    );
  } catch (err) {
    void err;
  }
}

async function assembleRemoteUploadWithCasMirror(
  cas: CasMediaChunkMirrorCallbacks | undefined,
  uploadStartFences: Map<string, number>,
  io: RemoteHostChunkIoOverrides | undefined,
  args: {
    hostUuid: string;
    remoteDir: string;
    uploadId: string;
    count: number;
    ext: string;
    expectedSize: number;
  },
): Promise<{ sha256: string; size: number }> {
  const uploadKey = args.uploadId.toLowerCase();
  const operationStartedAtMs = uploadStartFences.get(uploadKey) ?? Date.now();
  const target = await (io?.resolveTarget ?? resolveServiceableHostTarget)(args.hostUuid);
  let assembled: { sha256: string; size: number };
  let mirrorBytes: Buffer | null = null;
  try {
    assembled = await (io?.assembleFiles ?? assembleFiles)(target, {
      remoteDir: args.remoteDir,
      uploadId: args.uploadId,
      count: args.count,
      ext: args.ext,
      expectedSize: args.expectedSize,
    });
    if (cas?.mirrorRemotePathBytes && assembled.size <= MAX_CAS_MIRROR_BYTES) {
      mirrorBytes = await (io?.getFile ?? getFile)(
        target,
        `${args.remoteDir}/${assembled.sha256}.${args.ext}`,
      ).catch(() => null);
    }
  } finally {
    uploadStartFences.delete(uploadKey);
    target.psk?.fill(0);
  }
  if (cas?.mirrorRemotePathBytes && mirrorBytes !== null) {
    try {
      await cas.mirrorRemotePathBytes(
        `${args.remoteDir}/${assembled.sha256}.${args.ext}`,
        mirrorBytes,
        { operationStartedAtMs },
      );
    } catch (err) {
      void err;
    }
  }
  return assembled;
}

async function openRemoteHostMediaStreamOrHead(args: {
  hostUuid: string;
  remotePath: string;
  dest: NodeJS.WritableStream;
  resolveRange?: (totalSize: number) => { start: number; end: number } | null;
  isHead?: boolean;
  onReady: (info: {
    size: number;
    range?: { start: number; end: number } | null;
    contentLength?: number;
  }) => boolean;
}): Promise<"ok" | "missing" | "rejected" | "denied"> {
  const target = await resolveServiceableHostTarget(args.hostUuid);
  try {
    const st = await statFile(target, args.remotePath, { hash: false });
    if (!st.exists) return "missing";
    const size = st.size ?? 0;
    const range = args.isHead ? null : args.resolveRange ? args.resolveRange(size) : null;
    const contentLength = range ? range.end - range.start + 1 : size;
    if (args.isHead === true || contentLength === 0) {
      if (!args.onReady({ size, range, contentLength })) return "rejected";
      if (!args.isHead) (args.dest as NodeJS.WritableStream & { end: () => void }).end();
      return "ok";
    }
    return await streamFileTo(
      target,
      args.remotePath,
      args.dest,
      () => args.onReady({ size, range, contentLength }),
      range ? { range } : undefined,
    );
  } catch (err) {
    if (isNodeAgentExplicitDenialError(err)) return "denied";
    throw err;
  } finally {
    target.psk?.fill(0);
  }
}

export function createRemoteHostChunkHooks(
  cas?: CasMediaChunkMirrorCallbacks,
  io?: RemoteHostChunkIoOverrides,
): RemoteHostChunkHooks {
  const uploadStartFences = new Map<string, number>();
  return {
    pushRemoteHostUploadFromPath: (args) =>
      pushRemoteUploadFromPathWithCasMirror(cas, uploadStartFences, io, args),
    sumRemoteUploadUsage: async (args) => {
      const target = await (io?.resolveTarget ?? resolveServiceableHostTarget)(args.hostUuid);
      try {
        return await usageForDir(target, args.remoteDir);
      } finally {
        target.psk?.fill(0);
      }
    },
    assembleRemoteHostUpload: (args) =>
      assembleRemoteUploadWithCasMirror(cas, uploadStartFences, io, args),
    deleteRemoteHostUpload: async (args) => {
      await cas?.deleteRemotePathInCas?.(args.remotePath);
      const target = await (io?.resolveTarget ?? resolveServiceableHostTarget)(args.hostUuid);
      try {
        await (io?.deleteFile ?? deleteFile)(target, args.remotePath);
      } finally {
        target.psk?.fill(0);
      }
    },
    openRemoteHostMedia: openRemoteHostMediaStreamOrHead,
    openCasMediaFallback: cas?.openCasMediaFallback,
  };
}
