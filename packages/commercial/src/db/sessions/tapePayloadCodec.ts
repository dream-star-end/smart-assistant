import { createHash } from "node:crypto";
import { constants as fsConstants, existsSync, fstatSync, openSync, readSync, closeSync } from "node:fs";
import { mkdir, rename, chmod, open, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

export type TapePayloadEncoding = "raw" | "gzip" | "cold_cas";

export const DEFAULT_TAPE_COMPRESS_MIN_BYTES = 2048;
export const DEFAULT_TAPE_COMPRESS_LEVEL = 6;

const COLD_CAS_URI_RE = /^cas:\/\/sha256\/([0-9a-f]{64})$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const COLD_ENVELOPE_MAGIC = Buffer.from("OCCT1\0", "ascii");

export interface TapeColdBlobStore {
  storePhysicalObject(bytes: Uint8Array): Promise<{
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly storageUri: string;
  }>;
  readPhysicalObject(sha256: string): Promise<Buffer | null>;
}

export interface ColdCasEnvelopeInput {
  payload: Buffer;
  payloadSha256: string;
  visiblePayload: Buffer | null;
  visibleContentSha256: string | null;
}

export interface DecodedColdCasEnvelope {
  payload: Buffer;
  payloadSha256: string;
  visiblePayload: Buffer | null;
  visibleContentSha256: string | null;
}

interface ColdCasEnvelopeMeta {
  v: 1;
  payloadLen: number;
  payloadSha256: string;
  visibleLen: number | null;
  visibleContentSha256: string | null;
  visibleSameAsPayload?: boolean;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Check whether tape write-side gzip compression is enabled.
 * Enabled by default; set COMMERCIAL_TAPE_COMPRESS_WRITE=0 (or false) to fall back to raw writes.
 */
export function isTapeCompressWriteEnabled(
  envValue: string | undefined = process.env.COMMERCIAL_TAPE_COMPRESS_WRITE,
): boolean {
  if (envValue === undefined) return true;
  const trimmed = envValue.trim().toLowerCase();
  return trimmed !== "0" && trimmed !== "false";
}

export function normalizeTapePayloadEncoding(raw: unknown): TapePayloadEncoding {
  if (raw === "gzip" || raw === "cold_cas") return raw;
  return "raw";
}

/**
 * Compress a tape record payload with Node built-in zlib gzip when >= minBytes
 * (default 2KB) and compression reduces byte length.
 */
export function encodeTapePayload(
  raw: Buffer,
  options?: { compress?: boolean; minBytes?: number; level?: number },
): { bytes: Buffer; encoding: "raw" | "gzip" } {
  const compress = options?.compress ?? isTapeCompressWriteEnabled();
  const minBytes = options?.minBytes ?? DEFAULT_TAPE_COMPRESS_MIN_BYTES;
  if (!compress || raw.length < minBytes) {
    return { bytes: raw, encoding: "raw" };
  }
  const level = options?.level ?? DEFAULT_TAPE_COMPRESS_LEVEL;
  const compressed = gzipSync(raw, { level });
  if (compressed.length >= raw.length) {
    return { bytes: raw, encoding: "raw" };
  }
  return { bytes: compressed, encoding: "gzip" };
}

/**
 * Synchronous decoder for inline ('raw' | 'gzip') tape payloads.
 * Throws if encoding is 'cold_cas' (call decodeTapePayloadAsync instead).
 */
export function decodeTapePayload(
  bytes: Buffer,
  encoding?: string | null,
): Buffer {
  const normalized = normalizeTapePayloadEncoding(encoding);
  if (normalized === "raw") {
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  }
  if (normalized === "gzip") {
    return gunzipSync(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  }
  throw new Error("[tapePayloadCodec] cold_cas payload requires async decodeTapePayloadAsync");
}

/**
 * Pack raw payload + optional visible_payload into a single gzip-compressed CAS envelope.
 * Deduplicates visible_payload when byte-identical to payload.
 */
export function encodeColdCasEnvelope(input: ColdCasEnvelopeInput): Buffer {
  const visibleSameAsPayload =
    input.visiblePayload !== null && input.visiblePayload.equals(input.payload);
  const meta: ColdCasEnvelopeMeta = {
    v: 1,
    payloadLen: input.payload.length,
    payloadSha256: input.payloadSha256,
    visibleLen: input.visiblePayload === null ? null : input.visiblePayload.length,
    visibleContentSha256: input.visibleContentSha256,
    ...(visibleSameAsPayload ? { visibleSameAsPayload: true } : {}),
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), "utf8");
  const header = Buffer.alloc(COLD_ENVELOPE_MAGIC.length + 4);
  COLD_ENVELOPE_MAGIC.copy(header, 0);
  header.writeUInt32BE(metaBuf.length, COLD_ENVELOPE_MAGIC.length);
  const parts = visibleSameAsPayload || input.visiblePayload === null
    ? [header, metaBuf, input.payload]
    : [header, metaBuf, input.payload, input.visiblePayload];
  return gzipSync(Buffer.concat(parts), { level: DEFAULT_TAPE_COMPRESS_LEVEL });
}

/**
 * Decode and integrity-check a cold CAS envelope produced by encodeColdCasEnvelope.
 */
export function decodeColdCasEnvelope(compressed: Buffer): DecodedColdCasEnvelope {
  const raw = gunzipSync(compressed);
  if (
    raw.length < COLD_ENVELOPE_MAGIC.length + 4 ||
    !raw.subarray(0, COLD_ENVELOPE_MAGIC.length).equals(COLD_ENVELOPE_MAGIC)
  ) {
    throw new Error("[tapePayloadCodec] invalid cold CAS envelope magic");
  }
  const metaLen = raw.readUInt32BE(COLD_ENVELOPE_MAGIC.length);
  const metaStart = COLD_ENVELOPE_MAGIC.length + 4;
  const metaEnd = metaStart + metaLen;
  if (metaEnd > raw.length) {
    throw new Error("[tapePayloadCodec] truncated cold CAS envelope metadata");
  }
  const meta = JSON.parse(raw.subarray(metaStart, metaEnd).toString("utf8")) as ColdCasEnvelopeMeta;
  if (meta.v !== 1 || !Number.isSafeInteger(meta.payloadLen) || meta.payloadLen < 0) {
    throw new Error("[tapePayloadCodec] unsupported cold CAS envelope version");
  }
  const payloadStart = metaEnd;
  const payloadEnd = payloadStart + meta.payloadLen;
  if (payloadEnd > raw.length) {
    throw new Error("[tapePayloadCodec] truncated cold CAS envelope payload");
  }
  const payload = Buffer.from(raw.subarray(payloadStart, payloadEnd));
  if (sha256Hex(payload) !== meta.payloadSha256) {
    throw new Error("[tapePayloadCodec] cold CAS envelope payload SHA-256 mismatch");
  }
  let visiblePayload: Buffer | null = null;
  if (meta.visibleSameAsPayload) {
    visiblePayload = payload;
  } else if (meta.visibleLen !== null) {
    const visibleEnd = payloadEnd + meta.visibleLen;
    if (visibleEnd > raw.length) {
      throw new Error("[tapePayloadCodec] truncated cold CAS envelope visible payload");
    }
    visiblePayload = Buffer.from(raw.subarray(payloadEnd, visibleEnd));
  }
  if (visiblePayload !== null && meta.visibleContentSha256 !== null) {
    if (sha256Hex(visiblePayload) !== meta.visibleContentSha256) {
      throw new Error("[tapePayloadCodec] cold CAS envelope visible payload SHA-256 mismatch");
    }
  }
  return {
    payload,
    payloadSha256: meta.payloadSha256,
    visiblePayload,
    visibleContentSha256: meta.visibleContentSha256,
  };
}

export function parseColdCasBlobRef(ref: string | null | undefined): string | null {
  if (typeof ref !== "string") return null;
  const trimmed = ref.trim();
  const uriMatch = COLD_CAS_URI_RE.exec(trimmed);
  if (uriMatch) return uriMatch[1]!;
  if (SHA256_HEX_RE.test(trimmed)) return trimmed;
  return null;
}

/**
 * Pure L2 CAS object reader compatible with LocalCasArtifactBlobStore's
 * `objects/<sha256[0..2]>/<sha256>` layout (verifies SHA-256 on every read, O_NOFOLLOW).
 */
export function readLocalCasObjectBySha256(rootDir: string, sha256: string): Buffer | null {
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new Error("[tapePayloadCodec] invalid CAS sha256");
  }
  const objectPath = path.join(path.resolve(rootDir), "objects", sha256.slice(0, 2), sha256);
  if (!existsSync(objectPath)) return null;
  const fd = openSync(objectPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("[tapePayloadCodec] CAS object is not a regular file");
    const chunks: Buffer[] = [];
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(65_536);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.byteLength, null);
      if (n <= 0) break;
      const slice = Buffer.from(buf.subarray(0, n));
      hash.update(slice);
      chunks.push(slice);
      total += n;
    }
    const actualSha = hash.digest("hex");
    if (actualSha !== sha256) {
      throw new Error("[tapePayloadCodec] CAS object SHA-256 integrity mismatch");
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/**
 * Create a TapeColdBlobStore backed directly by a local CAS directory using the
 * exact same `objects/<sha256[0..2]>/<sha256>` layout as LocalCasArtifactBlobStore.
 */
export function createLocalCasTapeColdBlobStore(rootDir: string): TapeColdBlobStore {
  const resolvedRoot = path.resolve(rootDir);
  return {
    async storePhysicalObject(bytes: Uint8Array) {
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      const sha256 = sha256Hex(buf);
      const objectDir = path.join(resolvedRoot, "objects", sha256.slice(0, 2));
      const objectPath = path.join(objectDir, sha256);
      await mkdir(objectDir, { recursive: true });
      if (!existsSync(objectPath)) {
        const tmpPath = path.join(objectDir, `.tmp-${randomUUID()}`);
        const fh = await open(
          tmpPath,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
          0o600,
        );
        try {
          await fh.writeFile(buf);
          await fh.sync();
        } catch (err) {
          await fh.close().catch(() => {});
          await unlink(tmpPath).catch(() => {});
          throw err;
        }
        await fh.close();
        await chmod(tmpPath, 0o444);
        try {
          await rename(tmpPath, objectPath);
        } catch (err) {
          await unlink(tmpPath).catch(() => {});
          if (!existsSync(objectPath)) throw err;
        }
      }
      return Object.freeze({
        sha256,
        sizeBytes: buf.byteLength,
        storageUri: `cas://sha256/${sha256}`,
      });
    },
    async readPhysicalObject(sha256: string) {
      return readLocalCasObjectBySha256(resolvedRoot, sha256);
    },
  };
}

let registeredColdBlobStore: TapeColdBlobStore | null = null;
let cachedEnvColdDir: string | null = null;
let cachedEnvColdStore: TapeColdBlobStore | null = null;

/**
 * Register the process-wide TapeColdBlobStore (called from bootstrap with
 * LocalCasArtifactBlobStore or from tests).
 */
export function registerDefaultTapeColdBlobStore(store: TapeColdBlobStore | null): void {
  registeredColdBlobStore = store;
}

export function getDefaultTapeColdBlobStore(): TapeColdBlobStore | null {
  if (registeredColdBlobStore) return registeredColdBlobStore;
  const envDir = process.env.COMMERCIAL_TAPE_COLD_CAS_DIR?.trim();
  if (!envDir) return null;
  if (cachedEnvColdDir !== envDir || !cachedEnvColdStore) {
    cachedEnvColdDir = envDir;
    cachedEnvColdStore = createLocalCasTapeColdBlobStore(envDir);
  }
  return cachedEnvColdStore;
}

/**
 * Decode a tape record payload or visible_payload asynchronously, transparently
 * supporting 'raw', 'gzip', and 'cold_cas' (backed by LocalCasArtifactBlobStore).
 */
export async function decodeTapePayloadAsync(
  bytes: Buffer | null,
  encoding?: string | null,
  options?: {
    coldBlobRef?: string | null;
    field?: "payload" | "visible_payload";
    coldStore?: TapeColdBlobStore | null;
  },
): Promise<Buffer> {
  const normalized = normalizeTapePayloadEncoding(encoding);
  if (normalized === "raw") {
    if (bytes === null) throw new Error("[tapePayloadCodec] null raw payload");
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  }
  if (normalized === "gzip") {
    if (bytes === null) throw new Error("[tapePayloadCodec] null gzip payload");
    return gunzipSync(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  }
  const sha256 = parseColdCasBlobRef(options?.coldBlobRef);
  if (!sha256) {
    throw new Error(`[tapePayloadCodec] missing or invalid cold_blob_ref for cold_cas record`);
  }
  const store = options?.coldStore ?? getDefaultTapeColdBlobStore();
  if (!store) {
    throw new Error("[tapePayloadCodec] no TapeColdBlobStore configured to read cold_cas record");
  }
  const objectBytes = await store.readPhysicalObject(sha256);
  if (!objectBytes) {
    throw new Error(`[tapePayloadCodec] cold CAS object missing: ${sha256}`);
  }
  if (sha256Hex(objectBytes) !== sha256) {
    throw new Error(`[tapePayloadCodec] cold CAS object hash mismatch: ${sha256}`);
  }
  const envelope = decodeColdCasEnvelope(objectBytes);
  if (options?.field === "visible_payload") {
    if (envelope.visiblePayload !== null) return envelope.visiblePayload;
    return envelope.payload;
  }
  return envelope.payload;
}

/**
 * Decode both payload and optional visible_payload of a tape record row in one
 * CAS read when the record is stored in 'cold_cas'.
 */
export async function decodeTapeRecordFieldsAsync(
  row: {
    payload: Buffer;
    payload_encoding?: string | null;
    visible_payload?: Buffer | null;
    visible_payload_encoding?: string | null;
    cold_blob_ref?: string | null;
  },
  coldStore?: TapeColdBlobStore | null,
): Promise<{ payload: Buffer; visiblePayload: Buffer | null }> {
  const payloadEnc = normalizeTapePayloadEncoding(row.payload_encoding);
  const visibleEnc = normalizeTapePayloadEncoding(row.visible_payload_encoding);
  if (payloadEnc === "cold_cas" || visibleEnc === "cold_cas") {
    const sha256 = parseColdCasBlobRef(row.cold_blob_ref);
    if (!sha256) {
      throw new Error("[tapePayloadCodec] missing or invalid cold_blob_ref for cold_cas record");
    }
    const store = coldStore ?? getDefaultTapeColdBlobStore();
    if (!store) {
      throw new Error("[tapePayloadCodec] no TapeColdBlobStore configured to read cold_cas record");
    }
    const objectBytes = await store.readPhysicalObject(sha256);
    if (!objectBytes) {
      throw new Error(`[tapePayloadCodec] cold CAS object missing: ${sha256}`);
    }
    if (sha256Hex(objectBytes) !== sha256) {
      throw new Error(`[tapePayloadCodec] cold CAS object hash mismatch: ${sha256}`);
    }
    const envelope = decodeColdCasEnvelope(objectBytes);
    const payload = payloadEnc === "cold_cas"
      ? envelope.payload
      : decodeTapePayload(row.payload, payloadEnc);
    const visiblePayload = visibleEnc === "cold_cas"
      ? envelope.visiblePayload
      : row.visible_payload == null
        ? null
        : decodeTapePayload(row.visible_payload, visibleEnc);
    return { payload, visiblePayload };
  }
  const payload = decodeTapePayload(row.payload, payloadEnc);
  const visiblePayload = row.visible_payload == null
    ? null
    : decodeTapePayload(row.visible_payload, visibleEnc);
  return { payload, visiblePayload };
}
